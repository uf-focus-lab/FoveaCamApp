// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { FrameMeta } from "@lib/orchestrator/protocol";
import { ExposureJoin } from "@lib/exposure-record";
import type { ExposureRecord } from "core/Motion";
import type { MotionExposureRecord } from "@src/viewer/motion-record";
import type { GainObservation, RollingTelemetry, TargetExposure } from "./contract";
import type { Eye } from "@lib/eyes";
import type { FrameFeed } from "@lib/surface/client";
import type { Develop, Stages } from "@lib/surface/stages";
import type { Raster } from "./raster";

/** What a tile shows: its own source on the surface, and the digital gain still to apply. */
export type TargetTile = { feed: FrameFeed; stages: Stages };
/** One eye's frames, kept by the surface worker until they are shown or measured. */
export interface EyeFrames {
  /** Whether the frames are a mosaic, which takes its gain when it is developed. */
  readonly mosaic: boolean;
  /** Shows a frame on the tile `key`. */
  show(key: string, seq: number, develop: Develop): FrameFeed;
  /** How bright the frame is about `black`. */
  level(seq: number, black: number): Promise<number | null>;
  raster(seq: number, develop: Develop): Promise<Raster | null>;
}

type Held = { frames: EyeFrames; black: number };
type View = { eye: Eye; exposure: TargetExposure; raster?: Promise<Raster | null> };
type Stereo = (id: string, revision: number, left: Promise<Raster | null>, right: Promise<Raster | null>, exposureId: number) => void;

const STREAMS = { L: "left", R: "right" } as const;
const EYE_OF: Record<string, Eye> = { left: "L", right: "R" };
/** Frames waiting for their exposure record, per eye. */
const HELD_FRAMES = 6;
/** Exposure records kept for frames still on their way. */
const KNOWN_EXPOSURES = 64;

const nowNs = () => BigInt(Math.round(performance.now() * 1e6));

// Each fovea frame meets its exposure record through the recorder's join:
// in order per eye, anchored and verified by the strobe.
export class TargetFrames {
  private status?: RollingTelemetry;
  private join = this.createJoin();
  private fed = -1;
  private readonly exposures = new Map<number, TargetExposure>();
  private readonly held: Record<Eye, Map<number, Held>> = { L: new Map(), R: new Map() };
  private readonly gainSampledAt = new Map<string, number>();

  private readonly views = new Map<string, View>();

  constructor(
    /** Changes with what a tile shows, not with each of its frames. */
    private readonly tiles: Map<string, TargetTile>,
    private readonly focus?: () => string | null | undefined,
    private readonly stereo?: Stereo,
    private readonly steering?: () => string | null | undefined,
    private readonly observeGain?: (observation: GainObservation) => void,
    private readonly object?: (exposure: TargetExposure, eye: Eye, raster: Promise<Raster | null>) => void,
    /** The tile `key` shows nothing any more. */
    private readonly ended: (key: string) => void = () => {},
  ) {}

  private createJoin() {
    return new ExposureJoin({ streams: STREAMS, post: record => this.matched(record) });
  }

  frame(id: string, eye: Eye) {
    return this.tiles.get(eye + id) ?? null;
  }

  private drop(key: string) {
    this.views.delete(key);
    this.tiles.delete(key);
    this.gainSampledAt.delete(key);
    this.ended(key);
  }

  sync(status: RollingTelemetry) {
    this.status = status;
    if (status.phase === "starting") return;
    if (status.phase !== "running") {
      for (const key of [...this.views.keys()]) this.drop(key);
      this.exposures.clear();
      this.held.L.clear();
      this.held.R.clear();
      this.join = this.createJoin();
      this.fed = -1;
      return;
    }
    for (const [key, { eye, exposure }] of [...this.views]) {
      if (!this.targetFor(exposure, eye)) this.drop(key);
    }
    const now = nowNs();
    for (const exposure of status.exposures) {
      const { id } = exposure.record;
      if (id <= this.fed) continue;
      this.fed = id;
      this.exposures.set(id, exposure);
      if (this.exposures.size > KNOWN_EXPOSURES) this.exposures.delete(this.exposures.keys().next().value!);
      this.join.addRecord(exposure.record as ExposureRecord, now);
    }
    this.join.flush(now);
  }

  receive(eye: Eye, { deviceTimestamp: tNs, seq }: FrameMeta, frames: EyeFrames, blackLevelPct = 0) {
    if (!tNs || seq === undefined || !this.status) return;
    const { phase } = this.status;
    if (phase !== "running" && phase !== "starting") return;
    const held = this.held[eye];
    held.set(seq, { frames, black: blackLevelPct / 100 });
    if (held.size > HELD_FRAMES) held.delete(held.keys().next().value!);
    this.join.addFrame({ stream: STREAMS[eye], seq, logTimeNs: tNs, tNs }, nowNs());
  }

  private matched({ stream, sequence, exposureId }: MotionExposureRecord) {
    const eye = EYE_OF[stream];
    const held = eye && this.held[eye].get(sequence);
    if (!held) return;
    this.held[eye].delete(sequence);
    const exposure = this.exposures.get(exposureId);
    if (exposure && exposure.record.status === "Ok") this.deliver(eye, exposure, sequence, held);
  }

  private targetFor({ id, revision }: TargetExposure, eye: Eye) {
    const { eyeEnabledSince, revisions, targets } = this.status!;
    // An accepted visit keeps its exposure assignment through edits and steering.
    const since = eyeEnabledSince[id]?.[eye];
    if (since === undefined || revision < since || revision > revisions[id]) return;
    return targets.find(t => t.id === id && t.enabled && (t.eyes === "stereo" || t.eyes === eye));
  }

  private candidate(exposure: TargetExposure, eye: Eye) {
    if (this.status?.phase !== "running") return;
    const focus = this.focus?.();
    if (focus && focus !== exposure.id ||
        (this.views.get(eye + exposure.id)?.exposure.record.id ?? -Infinity) >= exposure.record.id) return;
    return this.targetFor(exposure, eye);
  }

  private deliver(eye: Eye, exposure: TargetExposure, seq: number, { frames, black }: Held) {
    const target = this.candidate(exposure, eye);
    if (!target) return;
    const { revisions, tracks } = this.status!;
    const { id, revision, paired } = exposure;
    const exposureId = exposure.record.id;
    const key = eye + id;
    const gain = exposure.gain?.[eye];
    const develop = { gainDb: gain?.digitalGainDb ?? 0, black };
    // A frame at a lost track's held aim measures nothing about the target.
    const measured = revision === revisions[id] && !exposure.steered && !exposure.trackLost && this.steering?.() !== id;
    // Measurements come before the frame moves to its tile.
    if (measured && gain?.auto && this.observeGain && exposureId - (this.gainSampledAt.get(key) ?? -Infinity) >= 4) {
      this.gainSampledAt.set(key, exposureId);
      void frames.level(seq, black).then(luma => {
        if (luma !== null && this.views.has(key)) this.observeGain!({ id, revision, exposureId, eye, luma });
      });
    }
    const verging = measured && target.autoVergence && !tracks.some(t => t.id === id && t.status !== "tracking");
    const object = target.program.kind === "object" && !!this.object;
    const raster = verging && (object ? exposure.wideVergence : this.stereo && paired) ? frames.raster(seq, develop) : undefined;

    const feed = frames.show(key, seq, develop);
    const stages: Stages = develop.gainDb && !frames.mosaic ? develop : {};
    const tile = this.tiles.get(key);
    if (tile?.feed !== feed || tile.stages.gainDb !== stages.gainDb || tile.stages.black !== stages.black)
      this.tiles.set(key, { feed, stages });
    this.views.set(key, { eye, exposure, raster });

    // Stereo feedback uses the active revision and one exposure of both eyes.
    if (!raster) return;
    if (object) return this.object!(exposure, eye, raster);
    const other = this.views.get((eye === "L" ? "R" : "L") + id);
    if (other?.raster && other.exposure.record.id === exposureId) {
      const [left, right] = eye === "L" ? [raster, other.raster] : [other.raster, raster];
      this.stereo!(id, revision, left, right, exposureId);
    }
  }
}
