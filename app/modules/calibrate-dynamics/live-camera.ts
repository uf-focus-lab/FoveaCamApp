// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
import { pixelFormatSpec } from "../../../docs/schema/pixel-formats";
import type { PipeBroker } from "@orchestrator/pipe-session";
import { rawPipeSpec, type RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CameraLease } from "@orchestrator/registry";
import type { VisionShmReader } from "@orchestrator/vision-shm-reader";
import { readerAddonPath } from "@orchestrator/vision-worker-host";
import { detectSpots, spread, type Spot } from "./analysis";
import type { FrameAnalysis } from "./rig";
import type { DynamicsRaster } from "./types";

/** Spots kept per frame; more regions than this is a cluttered scene. */
const MAX_SPOTS = 16;
/** A spot clears the background by this many robust sigmas. */
const NOISE_SIGMAS = 8;
/** Lit pixels a spot needs; isolated hot pixels never qualify. */
const MIN_SPOT_PIXELS = 4;

/** Median and robust sigma (scaled MAD) of a frame's pixels. */
export function noiseFloor({ pixels, max }: DynamicsRaster) {
  const counts = new Uint32Array(max + 1);
  let n = 0;
  for (let i = 0; i < pixels.length; i += 3) { counts[Math.min(max, pixels[i])]++; n++; }
  const quantile = (hist: Uint32Array, q: number) => {
    let seen = 0;
    for (let v = 0; v < hist.length; v++) if ((seen += hist[v]) > q * n) return v;
    return hist.length - 1;
  };
  const median = quantile(counts, 0.5);
  const deviations = new Uint32Array(max + 1);
  counts.forEach((c, v) => { if (c) deviations[Math.abs(v - median)] += c; });
  return { median, sigma: Math.max(1, 1.4826 * quantile(deviations, 0.5)) };
}

/** Spots that clear both the frame's own noise floor and the threshold
 *  floor (% of full scale); `faint` is the brightest blob that clears only
 *  the noise floor. */
export function analyzeFrame(raster: DynamicsRaster, thresholdPct: number): FrameAnalysis {
  const noise = noiseFloor(raster);
  const floor = noise.median + NOISE_SIGMAS * noise.sigma;
  const pct = (counts: number) => 100 * counts / raster.max;
  const spots = detectSpots(raster, Math.max(thresholdPct, pct(floor)), MIN_SPOT_PIXELS).slice(0, MAX_SPOTS);
  const faintSpots = spots.length ? [] : detectSpots(raster, pct(floor), MIN_SPOT_PIXELS);
  const faint = faintSpots.reduce<Spot | null>((a, b) => !a || b.peak > a.peak ? b : a, null);
  let brightest = 0;
  for (const value of raster.pixels) if (value > brightest) brightest = value;
  const lit = spread(raster, thresholdPct);
  const base = { spots, brightest, faint: faint && { x: faint.x, y: faint.y }, noise };
  return lit.spread ? { ...base, spread: { ...lit.spread } } : { ...base, spread: null, spreadInvalid: lit.invalid };
}

/** One triggered frame: its sequence, sensor time, analysis and a copy of
 *  its pixels that stays valid until handed back with `release`. */
export type LiveFrame = { seq: number; atNs: bigint; analysis: FrameAnalysis; pixels: Uint16Array };

export function openLiveCamera(lease: CameraLease, broker: PipeBroker, registry: RawPipeRegistry) {
  const { camera } = lease;
  const format = pixelFormatSpec(camera.pixel_format);
  if (!format || format.channels !== 1 || (format.dtype !== "U8" && format.dtype !== "U16"))
    throw new Error(camera.serial + " needs a monochrome or Bayer pixel format");
  const spec = rawPipeSpec(camera, undefined, 12);
  const reader = createRequire(import.meta.url)(readerAddonPath()) as VisionShmReader;
  const acquisition = registry.acquire({ kind: "raw", camera, pipeId: spec.id, spec });
  try {
    const pipe = broker.connect(spec.id);
    try {
      const { width, height } = pipe.spec;
      const n = width * height;
      const pixels = new Uint16Array(n);
      const dst = spec.dtype === "U16" ? pixels : new Uint8Array(n);
      const max = 2 ** spec.significantBits - 1;
      const raster: DynamicsRaster = { width, height, max, pixels };
      const handle = reader.open(pipe.shmName);
      const accept = (frame: { width: number; height: number }) => {
        if (frame.width !== width || frame.height !== height) throw new Error("Camera geometry changed during calibration");
        if (dst !== pixels) pixels.set(dst);
        return raster;
      };
      let previewSeq = 0n;
      const spare: Uint16Array[] = [];
      return {
        size: { width, height, max },
        latestSeq: () => reader.latestSeq(handle),
        resetPreview() { previewSeq = reader.latestSeq(handle); },
        /** The newest frame since the last call; the raster is reused. */
        preview(): DynamicsRaster | undefined {
          const frame = reader.readInto(handle, dst, previewSeq);
          if (!frame) return;
          if ("closed" in frame) throw new Error("Calibration camera disconnected");
          previewSeq = frame.seq;
          return accept(frame);
        },
        /** Triggered frames after `after`, each analysed as it is read. */
        collect(after: bigint, thresholdPct: number, observe?: (raster: DynamicsRaster, analysis: FrameAnalysis) => void): LiveFrame[] {
          const end = reader.latestSeq(handle);
          const found: LiveFrame[] = [];
          for (let seq = after + 1n; seq <= end; seq++) {
            const frame = reader.readSeqInto(handle, dst, seq);
            if (frame && "closed" in frame) throw new Error("Calibration camera disconnected");
            if (!frame || "gone" in frame || "notYet" in frame) continue;
            const atNs = frame.meta.deviceTimestamp;
            // A calibrated sensor clock stamps triggered frames in host time.
            if (!atNs || atNs === frame.meta.systemTimestamp) continue;
            const analysis = analyzeFrame(accept(frame), thresholdPct);
            observe?.(raster, analysis);
            const held = spare.pop() ?? new Uint16Array(n);
            held.set(pixels);
            found.push({ seq: Number(seq), atNs, analysis, pixels: held });
          }
          return found;
        },
        /** A collected frame's pixels, as a raster. */
        rasterOf(frame: LiveFrame): DynamicsRaster { return { width, height, max, pixels: frame.pixels }; },
        /** Hands a collected frame's pixels back for reuse. */
        release(frame: LiveFrame) { spare.push(frame.pixels); },
        close() {
          try { reader.close(handle); }
          finally {
            try { broker.disconnect(spec.id); }
            finally { acquisition.release(); }
          }
        },
      };
    } catch (error) {
      broker.disconnect(spec.id);
      throw error;
    }
  } catch (error) {
    acquisition.release();
    throw error;
  }
}

export type LiveCamera = ReturnType<typeof openLiveCamera>;

// The Blackfly driver can deliver a burst of queued preview frames after
// TriggerWidth is acknowledged. Establish a quiet boundary on both raw pipes.
export async function drainPreview(readers: { latestSeq(): bigint }[], signal: AbortSignal) {
  const deadline = performance.now() + 1500;
  let seq = readers.map(r => r.latestSeq());
  let quietSince = performance.now();
  while (performance.now() - quietSince < 100) {
    await sleep(10, undefined, { signal });
    if (performance.now() > deadline) throw new Error("Camera still streaming after trigger setup. Check trigger mode.");
    const next = readers.map(r => r.latestSeq());
    if (next.some((value, i) => value !== seq[i])) quietSince = performance.now();
    seq = next;
  }
}
