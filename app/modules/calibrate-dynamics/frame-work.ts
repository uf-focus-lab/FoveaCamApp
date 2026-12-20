// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The per-frame image work of Mirror Dynamics. The frame workers
// (frame-worker.ts) run it so the orchestrator loop never carries it; tests
// may run it inline. Pure: no orchestrator or Node imports.
import { makeMat } from "@lib/mat";
import type { Mat } from "core/Vision";
import { bandSpread, windowSpread, type SpreadResult, type Spot } from "./analysis";
import { analyzeFrame } from "./frame-analysis";
import { FrameEvidence } from "./frame-evidence";
import { siteBackgrounds, swingProfile, type Zoom } from "./procedure";
import { fitStreak, type StreakRead, type StreakSeed } from "./resonance";
import type { FrameAnalysis } from "./rig";
import type { DynamicsRaster } from "./types";

type Pt = { x: number; y: number };
export type Box = { x0: number; y0: number; x1: number; y1: number };
export type View = "L" | "R" | "C";
export type ViewSize = { width: number; height: number; max: number };
export type EvidenceKind = "alignment" | "scan" | "flash" | "clipped";
export type EvidenceFrame = "windowFrame" | "plainWindowFrame" | "flashFrame" | "clippedFrame" | "trailFrame" | "scanFrame" | "alignmentFrame";

/** What to compute on one frame; every op is optional. */
export type FrameOps = {
  thresholdPct: number;
  /** Spots, noise and the lit spread over the whole frame. */
  frame?: boolean;
  /** Lit spread inside a window. */
  window?: Box;
  /** Spread inside a box over its own border's background. */
  band?: Box;
  /** A band about the frame's single clean spot, ± along x and across y. */
  stillBand?: { along: number; across: number };
  /** Light profile along `e` about `center`, less the band's background or the frame's median. */
  profile?: { center: Pt; e: Pt; reach: number; across: number; background: "band" | "median" };
  /** Streak amplitude fitted to the profile. */
  streak?: { dot: Float64Array; pulses: number; step: number; maxPx: number; seed: StreakSeed | null };
  /** Brightest pixel inside a box, share of full scale. */
  peak?: Box;
  /** Pixels at full scale. */
  fullPx?: boolean;
  /** Folds the frame into the view's evidence images; "scan" counts the clean spot's peak when `frame` ran. */
  evidence?: EvidenceKind;
};

export type FrameResult = {
  analysis?: FrameAnalysis;
  window?: SpreadResult;
  band?: SpreadResult;
  stillBand?: SpreadResult | null;
  profile?: Float64Array;
  streak?: StreakRead;
  peak?: number;
  fullPx?: number;
};

export type EvidenceImage = { bytes: Uint8Array; shape: number[]; channels: number };
export type WorkIn =
  | { kind: "init"; views: Partial<Record<View, ViewSize>> }
  | { kind: "run"; id: number; view: View; raster: DynamicsRaster; ops: FrameOps }
  | { kind: "beginSweep"; view: View; zoom: Zoom | null }
  | { kind: "beginBatch"; view: View }
  | { kind: "evidenceFrame"; id: number; view: View; which: EvidenceFrame };
export type WorkOut =
  | { kind: "result"; id: number; result: FrameResult }
  | { kind: "frame"; id: number; frame: EvidenceImage | null }
  | { kind: "error"; id: number; message: string };

/** Per-frame image work, off the orchestrator loop. */
export interface FrameAnalyzer {
  run(view: View, raster: DynamicsRaster, ops: FrameOps): Promise<FrameResult>;
  beginSweep(view: View, zoom: Zoom | null): void;
  beginBatch(view: View): void;
  frame(view: View, which: EvidenceFrame): Promise<Mat<Uint8Array> | undefined>;
  /** Each worker thread's event-loop utilization since the last call, 0–1 (none inline). */
  load?(): number[];
  close(): void;
}

/** Frame buffers alive in this thread, for the retention check. */
let liveBuffers = 0;
const collected = new FinalizationRegistry<null>(() => { liveBuffers--; });
export const liveFrameBuffers = () => liveBuffers;
/** Pixels in shared memory: a worker reads them where they lie. */
export const sharedPixels = (n: number) => {
  const pixels = new Uint16Array(new SharedArrayBuffer(2 * n));
  liveBuffers++;
  collected.register(pixels, null);
  return pixels;
};

export const cleanSpot = (spots: Spot[]) => spots.length === 1 && !spots[0].rejection ? spots[0] : null;

/** The worker's state: one evidence image set per view. */
export class FrameWork {
  private evidence: Partial<Record<View, FrameEvidence>> = {};

  handle(message: WorkIn): WorkOut | null {
    switch (message.kind) {
      case "init":
        for (const [view, size] of Object.entries(message.views) as [View, ViewSize][])
          this.evidence[view] = new FrameEvidence(size.width, size.height, size.max);
        return null;
      case "beginSweep":
        this.evidence[message.view]?.beginSweep(message.zoom);
        return null;
      case "beginBatch":
        this.evidence[message.view]?.beginBatch();
        return null;
      case "evidenceFrame":
        return { kind: "frame", id: message.id, frame: this.image(message.view, message.which) };
      case "run":
        try {
          return { kind: "result", id: message.id, result: this.run(message.view, message.raster, message.ops) };
        } catch (error) {
          return { kind: "error", id: message.id, message: (error as Error).message };
        }
    }
  }

  image(view: View, which: EvidenceFrame): EvidenceImage | null {
    const e = this.evidence[view];
    const mat = !e ? undefined : which === "plainWindowFrame" ? e.windowFrame(true) : e[which]();
    return mat ? { bytes: mat, shape: [...mat.shape], channels: mat.channels } : null;
  }

  run(view: View, raster: DynamicsRaster, ops: FrameOps): FrameResult {
    const out: FrameResult = {};
    if (ops.frame || ops.stillBand) out.analysis = analyzeFrame(raster, ops.thresholdPct);
    if (ops.window) out.window = windowSpread(raster, ops.window, ops.thresholdPct);
    if (ops.band) out.band = bandSpread(raster, ops.band);
    if (ops.stillBand) {
      const spot = cleanSpot(out.analysis!.spots), { along, across } = ops.stillBand;
      out.stillBand = spot ? bandSpread(raster, { x0: spot.x - along, x1: spot.x + along, y0: spot.y - across, y1: spot.y + across }) : null;
    }
    if (ops.profile) {
      const p = ops.profile;
      const background = p.background === "band" ? out.band?.background ?? 0 : medianOf(raster);
      out.profile = swingProfile(raster, p.center, p.e, p.reach, p.across, background, undefined, siteBackgrounds(raster, background));
      if (ops.streak) {
        const st = ops.streak;
        out.streak = fitStreak(out.profile, st.dot, st.pulses, st.step, st.maxPx, st.seed);
      }
    }
    if (ops.peak) out.peak = peakIn(raster, ops.peak);
    if (ops.fullPx) {
      let full = 0;
      for (const v of raster.pixels) if (v >= raster.max) full++;
      out.fullPx = full;
    }
    const e = this.evidence[view];
    if (e && ops.evidence) {
      if (ops.evidence === "alignment") e.observeAlignment(raster.pixels);
      else if (ops.evidence === "scan") e.observeScan(raster.pixels, out.analysis && cleanSpot(out.analysis.spots)?.peak);
      else if (ops.evidence === "flash") e.observeFlash(raster.pixels);
      else e.observeClipped(raster.pixels);
    }
    return out;
  }
}

/** The work on the calling thread: for tests and tools, never the orchestrator. */
export function inlineFrameWork(views: Partial<Record<View, ViewSize>>): FrameAnalyzer {
  const work = new FrameWork();
  work.handle({ kind: "init", views });
  return {
    run: async (view, raster, ops) => work.run(view, raster, ops),
    beginSweep: (view, zoom) => { work.handle({ kind: "beginSweep", view, zoom }); },
    beginBatch: view => { work.handle({ kind: "beginBatch", view }); },
    frame: async (view, which) => imageMat(work.image(view, which)),
    close() {},
  };
}

export const imageMat = (image: EvidenceImage | null) => image ? makeMat(image.bytes, image.shape, image.channels) : undefined;

/** Median of every third pixel: the frame's background. */
function medianOf({ pixels, max }: DynamicsRaster) {
  const counts = new Uint32Array(max + 1);
  let n = 0;
  for (let i = 0; i < pixels.length; i += 3) { counts[Math.min(max, pixels[i])]++; n++; }
  let seen = 0;
  for (let v = 0; v < counts.length; v++) if ((seen += counts[v]) > n / 2) return v;
  return 0;
}

function peakIn(raster: DynamicsRaster, box: Box) {
  let peak = 0;
  for (let y = Math.max(0, Math.floor(box.y0)); y <= Math.min(raster.height - 1, box.y1); y++)
    for (let x = Math.max(0, Math.floor(box.x0)); x <= Math.min(raster.width - 1, box.x1); x++)
      peak = Math.max(peak, raster.pixels[y * raster.width + x]);
  return peak / raster.max;
}
