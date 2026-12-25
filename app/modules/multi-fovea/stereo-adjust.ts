// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { computed, onScopeDispose, watch } from "vue";
import { usePipeHeld, type HeldFrames, type Session } from "@lib/orchestrator/client";
import type { MultiFoveaContract, StereoObservation, TargetExposure } from "./contract";
import type { MatchRequest } from "./match-rasters";
import type { Raster } from "./raster";
import type { WideMatchInput } from "./wide-vergence-match";
import { fixedVergenceToleranceUs, trackingVergenceToleranceUs } from "./vergence-sync";
import { openHelper, type Helper } from "@lib/surface/client";
import type { Eye } from "@lib/eyes";
import { nsToUs } from "@lib/util/time";

type Identity = Pick<StereoObservation, "id" | "revision" | "exposureId">;

/** Wide frames the worker keeps for an exposure whose fovea frame is still on its way. */
const WIDE_FRAMES = 16;

export function useStereoAdjustment(session: Session<MultiFoveaContract>) {
  let worker: Helper | undefined;
  let current: Identity | undefined;
  let wideAtUs: number | undefined;
  /** Requests of an earlier run answer to nobody. */
  let generation = 0;
  const queue = new Map<string, () => void>();
  const wideFrames: Array<{ atUs: number; seq: number; held: HeldFrames }> = [];
  const objects = new Map<string, { exposure: TargetExposure; eyes: Partial<Record<Eye, Promise<Raster | null>>> }>();

  function reset() {
    generation++;
    worker?.terminate();
    worker = undefined;
    current = undefined;
    queue.clear();
    wideFrames.length = 0;
    objects.clear();
  }

  function finish() {
    current = undefined;
    queue.values().next().value?.();
  }

  function fail(identity: Identity) {
    worker?.terminate();
    worker = undefined;
    void session.call("observeStereo", { ...identity, match: null }).catch(() => {});
    finish();
  }

  function send(identity: Identity, data: MatchRequest, transfers: ArrayBuffer[], atUs?: number) {
    try {
      if (!worker) {
        worker = openHelper("stereo-adjust");
        worker.onmessage = ({ data: result }) => {
          if (current) void session.call("observeStereo", { ...current, match: result.match ?? null,
            ...(wideAtUs !== undefined && { wide: { atUs: wideAtUs, matches: result.matches } }) }).catch(() => {});
          finish();
        };
        worker.onerror = () => { if (current) fail(current); };
        worker.onmessageerror = () => { if (current) fail(current); };
      }
      current = identity;
      wideAtUs = atUs;
      worker.postMessage(data, transfers);
    } catch {
      fail(identity);
    }
  }
  /** `prepare` gets the pictures; the newest request of a target waits while another runs. */
  function submit(id: string, identity: Identity, prepare: () => Promise<{ data: MatchRequest; pictures: Raster[] } | null>, atUs?: number) {
    const next = () => {
      queue.delete(id);
      current = identity;
      const run = generation;
      void prepare().then(ready => {
        if (run !== generation) return;
        if (ready) send(identity, ready.data, ready.pictures.map(p => p.data), atUs);
        else fail(identity);
      });
    };
    if (current) queue.set(id, next);
    else next();
  }

  const target = (id: string) => session.telemetry.rolling.targets.find(t => t.id === id);
  function dispatchObject(id: string) {
    const object = objects.get(id);
    if (!object) return;
    const { exposure: { revision, record: { id: exposureId }, wideVergence: crop }, eyes } = object;
    if (!crop || Object.keys(eyes).length < Object.keys(crop.eyes).length) return;
    const latest = wideFrames.at(-1)?.atUs;
    if (latest === undefined || latest < crop.atUs) return;
    const toleranceUs = crop.velocityPxPerUs ? trackingVergenceToleranceUs : fixedVergenceToleranceUs;
    const frame = wideFrames.filter(frame => Math.abs(frame.atUs - crop.atUs) <= toleranceUs)
      .sort((a, b) => Math.abs(a.atUs - crop.atUs) - Math.abs(b.atUs - crop.atUs))[0];
    if (!frame) {
      if (latest > crop.atUs + toleranceUs) {
        objects.delete(id);
        void session.call("observeStereo", { id, revision, exposureId, match: null }).catch(() => {});
      }
      return;
    }
    objects.delete(id);
    const dt = frame.atUs - crop.atUs;
    // Exposure telemetry is reactive. Send only plain geometry and raster data.
    const alignedCrop: WideMatchInput["crop"] = { atUs: crop.atUs, center: { ...crop.center }, eyes: {} };
    for (const eye of ["L", "R"] as const) {
      const geometry = crop.eyes[eye];
      if (geometry) alignedCrop.eyes[eye] = {
        center: { ...geometry.center }, scale: { ...geometry.scale }, toe: geometry.toe,
        inverseHomography: Array.from(geometry.inverseHomography),
      };
    }
    const velocity = crop.velocityPxPerUs;
    if (velocity) {
      alignedCrop.center.x += dt * velocity.x;
      alignedCrop.center.y += dt * velocity.y;
    }
    const wide = frame.held.pixels(frame.seq);
    submit(id, { id, revision, exposureId }, async () => {
      const [image, left, right] = await Promise.all([wide, eyes.L, eyes.R]);
      if (!image) return null;
      return {
        data: { crop: alignedCrop, wide: image, eyes: { ...(left && { L: left }), ...(right && { R: right }) },
          minScore: target(id)?.vergence?.minScore },
        pictures: [image, left, right].filter(p => !!p),
      };
    }, frame.atUs);
  }

  const verging = computed(() => session.telemetry.rolling.phase === "running" &&
    session.telemetry.rolling.targets.some(t => t.enabled && t.autoVergence && t.program.kind === "object"));
  usePipeHeld(() => verging.value ? session.state.undistortPipe : null, { keep: WIDE_FRAMES, rate: true },
    (held, _width, _height, { deviceTimestamp, seq }) => {
      if (!deviceTimestamp || seq === undefined) return;
      const atUs = nsToUs(deviceTimestamp);
      if (atUs <= (wideFrames.at(-1)?.atUs ?? -Infinity)) return;
      wideFrames.push({ atUs, seq, held });
      // Marker telemetry can arrive several wide frames later.
      while (wideFrames.length > WIDE_FRAMES || atUs - wideFrames[0].atUs > 250_000) wideFrames.shift();
      for (const id of objects.keys()) dispatchObject(id);
    });
  watch(() => session.telemetry.rolling.phase, phase => { if (phase !== "running") reset(); }, { flush: "sync" });
  onScopeDispose(reset);

  return {
    object(exposure: TargetExposure, eye: Eye, raster: Promise<Raster | null>) {
      const { id } = exposure;
      let object = objects.get(id);
      const previous = object?.exposure;
      if (!object || previous?.revision !== exposure.revision || previous.record.id !== exposure.record.id) {
        object = { exposure, eyes: {} };
        objects.set(id, object);
        if (objects.size > 16) objects.delete(objects.keys().next().value!);
      }
      object.eyes[eye] = raster;
      dispatchObject(id);
    },
    stereo(id: string, revision: number, left: Promise<Raster | null>, right: Promise<Raster | null>, exposureId: number) {
      const kind = target(id)?.program.kind;
      const strip = kind === "strip", ring = kind === "ring";
      submit(id, { id, revision, exposureId }, async () => {
        const [a, b] = await Promise.all([left, right]);
        return a && b && {
          data: { left: a, right: b, ...(!ring && { rows: strip ? 640 : 192 }), strip, ring,
            minScore: target(id)?.vergence?.minScore },
          pictures: [a, b],
        };
      });
    },
  };
}
