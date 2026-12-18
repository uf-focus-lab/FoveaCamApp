// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
import { pixelFormatSpec } from "../../../docs/schema/pixel-formats";
import type { PipeBroker } from "@orchestrator/pipe-session";
import { rawPipeSpec, type RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CameraLease } from "@orchestrator/registry";
import type { ShmFrame, VisionShmReader } from "@orchestrator/vision-shm-reader";
import { readerAddonPath } from "@orchestrator/vision-worker-host";
import { detectSpots, spread, type Spot } from "./analysis";
import { FrameEvidence } from "./frame-evidence";
import type { LiveSettings } from "./study";

/** One triggered frame: its sequence and sensor time, the LED spot of a short
 *  exposure and the lit-pixel spread of a long one. */
export type LiveFrame = { seq: number; atNs: bigint; spot?: Spot; invalid?: string;
  spread?: { sxx: number; syy: number; sxy: number }; ringInvalid?: string };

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
      const evidence = new FrameEvidence(width, height, max);
      const handle = reader.open(pipe.shmName);
      const analyze = (frame: ShmFrame, { thresholdPct }: LiveSettings) => {
        if (frame.width !== width || frame.height !== height)
          throw new Error("Camera geometry changed during calibration");
        if (dst !== pixels) pixels.set(dst);
        const spots = detectSpots({ width, height, max, pixels }, thresholdPct);
        const spot = spots.length === 1 ? spots[0] : undefined;
        const invalid = spots.length > 1 ? "Multiple bright regions" : spot?.rejection === "edge"
          ? "LED touches the frame edge" : spot?.rejection === "saturated" ? "LED is saturated" : undefined;
        return { invalid, spot };
      };
      let previewSeq = 0n;
      let consecutive = 0;
      return {
        latestSeq: () => reader.latestSeq(handle),
        alignmentFrame: () => evidence.alignmentFrame(),
        beginSweep: () => evidence.beginSweep(),
        scanFrame: () => evidence.scanFrame(),
        trailFrame: () => evidence.trailFrame(),
        resetPreview() {
          previewSeq = reader.latestSeq(handle);
          consecutive = 0;
        },
        preview(settings: LiveSettings) {
          const frame = reader.readInto(handle, dst, previewSeq);
          if (!frame) { consecutive = 0; return; }
          if ("closed" in frame) throw new Error("Calibration camera disconnected");
          previewSeq = frame.seq;
          const { spot, invalid } = analyze(frame, settings);
          evidence.observeAlignment(pixels);
          const centered = spot && spot.x >= width * 0.15 && spot.x <= width * 0.85 &&
            spot.y >= height * 0.15 && spot.y <= height * 0.85;
          consecutive = !invalid && centered ? consecutive + 1 : 0;
          const ready = consecutive >= 3;
          const message = invalid ?? (!spot ? "LED not visible" : !centered
            ? "Move the LED inward" : ready ? "LED ready" : "Checking spot");
          return { width, height, spot, message, ready };
        },
        /** Triggered frames after `after`, with both the spot and the spread. */
        collect(after: bigint, settings: LiveSettings): LiveFrame[] {
          evidence.beginBatch();
          const end = reader.latestSeq(handle);
          const found: LiveFrame[] = [];
          for (let seq = after + 1n; seq <= end; seq++) {
            const frame = reader.readSeqInto(handle, dst, seq);
            if (frame && "closed" in frame) throw new Error("Calibration camera disconnected");
            if (!frame || "gone" in frame || "notYet" in frame) continue;
            const atNs = frame.meta.deviceTimestamp;
            // A calibrated sensor clock stamps triggered frames in host time.
            if (!atNs || atNs === frame.meta.systemTimestamp) continue;
            const detection = analyze(frame, settings);
            const lit = spread({ width, height, max, pixels }, settings.thresholdPct);
            evidence.observeScan(pixels, detection.invalid ? undefined : detection.spot?.peak);
            found.push({ seq: Number(seq), atNs, ...detection, spread: "spread" in lit ? lit.spread : undefined,
              ringInvalid: "invalid" in lit ? lit.invalid : undefined });
          }
          return found;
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
