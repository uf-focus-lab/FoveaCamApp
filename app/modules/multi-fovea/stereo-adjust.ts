// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onScopeDispose, watch } from "vue";
import type { Session, StreamPayload } from "@lib/orchestrator/client";
import type { MultiFoveaContract, StereoObservation, TargetExposure } from "./contract";
import type { StereoStrip } from "./stereo-match";
import type { WideMatchInput, WideRaster } from "./wide-vergence-match";
import { fixedVergenceToleranceUs, trackingVergenceToleranceUs } from "./vergence-sync";
import StereoWorker from "./stereo-adjust.worker.ts?worker&inline";

type Identity = Pick<StereoObservation, "id" | "revision" | "visit" | "run" | "marker">;
type Eye = "L" | "R";

export function useStereoAdjustment(session: Session<MultiFoveaContract>,
                                    center?: () => StreamPayload | null | undefined) {
  let worker: Worker | undefined;
  let current: Identity | undefined;
  let wideAtUs: number | undefined;
  const queue = new Map<string, () => void>();
  const wideFrames: Array<{ atUs: number; image: WideRaster }> = [];
  const objects = new Map<string, { exposure: TargetExposure; eyes: WideMatchInput["eyes"] }>();

  function reset() {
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

  function send(identity: Identity, data: StereoStrip | WideMatchInput, transfers: ArrayBuffer[], atUs?: number) {
    try {
      if (!worker) {
        worker = new StereoWorker();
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
  function submit(id: string, run: () => void) {
    const next = () => {
      queue.delete(id);
      run();
    };
    if (current) queue.set(id, next);
    else next();
  }

  const target = (id: string) => session.telemetry.rolling.targets.find(t => t.id === id);
  function dispatchObject(id: string) {
    const object = objects.get(id);
    if (!object) return;
    const { exposure: { revision, visit, run, marker, wideVergence: crop }, eyes } = object;
    if (!crop || Object.keys(eyes).length < Object.keys(crop.eyes).length) return;
    const latest = wideFrames.at(-1)?.atUs;
    if (latest === undefined || latest < crop.atUs) return;
    const toleranceUs = crop.velocityPxPerUs ? trackingVergenceToleranceUs : fixedVergenceToleranceUs;
    const frame = wideFrames.filter(frame => Math.abs(frame.atUs - crop.atUs) <= toleranceUs)
      .sort((a, b) => Math.abs(a.atUs - crop.atUs) - Math.abs(b.atUs - crop.atUs))[0];
    if (!frame) {
      if (latest > crop.atUs + toleranceUs) {
        objects.delete(id);
        void session.call("observeStereo", { id, revision, visit, run, marker, match: null }).catch(() => {});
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
    submit(id, () => send({ id, revision, visit, run, marker },
      { crop: alignedCrop, wide: frame.image, eyes, minScore: target(id)?.vergence?.minScore }, [], frame.atUs));
  }

  if (center) watch(center, payload => {
    const ns = payload?.meta?.deviceTimestamp;
    if (!payload?.data || !ns || payload.source?.kind !== "pipe" ||
        payload.source.id !== session.state.undistortPipe || session.telemetry.rolling.phase !== "running" ||
        !session.telemetry.rolling.targets.some(t => t.enabled && t.autoVergence && t.program.kind === "object")) return;
    const atUs = Number(ns / 1000n);
    if (atUs <= (wideFrames.at(-1)?.atUs ?? -Infinity)) return;
    const { shape, channels, data } = payload;
    const pixels = shape[0] * shape[1];
    if (channels !== 4 || data.byteLength < pixels * 4) return;
    const rgba = new Uint8Array(data);
    const luma = new Uint8Array(pixels);
    for (let i = 0, j = 0; i < pixels; i++, j += 4)
      luma[i] = (rgba[j] + 2 * rgba[j + 1] + rgba[j + 2]) >> 2;
    wideFrames.push({ atUs, image: { shape: [shape[0], shape[1]], channels: 1, data: luma.buffer } });
    // Raw conversion and marker telemetry can arrive several wide frames later.
    while (wideFrames.length > 24 || atUs - wideFrames[0].atUs > 250_000) wideFrames.shift();
    for (const id of objects.keys()) dispatchObject(id);
  }, { flush: "sync" });
  watch(() => session.telemetry.rolling.phase, phase => { if (phase !== "running") reset(); }, { flush: "sync" });
  onScopeDispose(reset);

  return {
    object(exposure: TargetExposure, eye: Eye, payload: StreamPayload) {
      const { id } = exposure;
      let object = objects.get(id);
      const previous = object?.exposure;
      if (!object || previous?.revision !== exposure.revision || previous.run !== exposure.run ||
          previous.visit !== exposure.visit || previous.marker !== exposure.marker) {
        object = { exposure, eyes: {} };
        objects.set(id, object);
        if (objects.size > 16) objects.delete(objects.keys().next().value!);
      }
      const { shape, channels, data } = payload;
      object.eyes[eye] = { shape: [shape[0], shape[1]], channels, data };
      dispatchObject(id);
    },
    stereo(id: string, revision: number, left: StreamPayload, right: StreamPayload,
           visit: number, run: number, marker: number) {
      const [rows, width] = left.shape;
      if (!left.data || !right.data || left.channels !== 4 || right.channels !== 4 ||
          right.shape[0] !== rows || right.shape[1] !== width) return;
      const kind = target(id)?.program.kind;
      const strip = kind === "strip", ring = kind === "ring";
      const height = ring ? rows : Math.min(strip ? 640 : 192, rows);
      const start = Math.floor((rows - height) / 2) * width * 4;
      const end = start + height * width * 4;
      const a = left.data.slice(start, end), b = right.data.slice(start, end);
      submit(id, () => send({ id, revision, visit, run, marker },
        { width, height, left: a, right: b, minScore: target(id)?.vergence?.minScore,
          strip, ring, correlationOnly: true }, [a, b]));
    },
  };
}
