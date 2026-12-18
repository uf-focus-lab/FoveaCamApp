// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
import { pixelFormatSpec } from "../../../docs/schema/pixel-formats";
import type { PipeBroker } from "@orchestrator/pipe-session";
import { rawPipeSpec, type RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CameraLease } from "@orchestrator/registry";
import type { VisionShmReader } from "@orchestrator/vision-shm-reader";
import { readerAddonPath } from "@orchestrator/vision-worker-host";
import { detectSpots, spread } from "./analysis";
import type { FrameAnalysis } from "./rig";
import type { DynamicsRaster } from "./types";

/** Spots kept per frame; more regions than this is a cluttered scene. */
const MAX_SPOTS = 16;

export function analyzeFrame(raster: DynamicsRaster, thresholdPct: number): FrameAnalysis {
  const spots = detectSpots(raster, thresholdPct).slice(0, MAX_SPOTS);
  let brightest = 0, at = -1;
  raster.pixels.forEach((value, i) => { if (value > brightest) { brightest = value; at = i; } });
  const brightestAt = at < 0 ? null : { x: at % raster.width, y: Math.floor(at / raster.width) };
  const lit = spread(raster, thresholdPct);
  const base = { spots, brightest, brightestAt };
  return lit.spread ? { ...base, spread: { ...lit.spread } } : { ...base, spread: null, spreadInvalid: lit.invalid };
}

/** One triggered frame: its sequence, sensor time and analysis. */
export type LiveFrame = { seq: number; atNs: bigint; analysis: FrameAnalysis };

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
            found.push({ seq: Number(seq), atNs, analysis });
          }
          return found;
        },
        /** A frame still in the ring, read again; the raster is reused. */
        reread(seq: number): DynamicsRaster | null {
          const frame = reader.readSeqInto(handle, dst, BigInt(seq));
          if (!frame || "closed" in frame || "gone" in frame || "notYet" in frame) return null;
          return accept(frame);
        },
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
