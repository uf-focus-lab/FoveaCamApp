import { createRequire } from "node:module";
import { setImmediate as yieldTurn, setTimeout as delay } from "node:timers/promises";
import type { MessagePort } from "node:worker_threads";
import { reducePixelRaster, type RasterRange } from "./pixel-raster.js";
import type { PipeInput } from "./vision-worker-protocol.js";
import type { ShmFrame, VisionShmReader } from "./vision-shm-reader.js";

export type PixelIngressInit = {
  input: PipeInput;
  readerPath: string;
  enabled: boolean;
};

export type PixelIngressFrame = {
  kind: "frame";
  epoch: number;
  buffer: ArrayBuffer;
  source: ShmFrame;
  range: RasterRange;
  queuedAt: bigint;
  readMs: number;
  preprocessMs: number;
  leased: number;
};

export type PixelIngressOutput = PixelIngressFrame |
  { kind: "overwritten"; count: number } |
  { kind: "closed" } |
  { kind: "error"; message: string };

export type PixelIngressControl =
  { kind: "epoch"; epoch: number; enabled: boolean } |
  { kind: "release"; buffer: ArrayBuffer };

// At the standard 1440 × 1080 size, this stores about 467 ms of 60 Hz ingress.
// Bigger source footprints reduce the slot count to bound resident memory.
const MAX_LEASES = 28;
const MAX_QUEUE_BYTES = 48 * 1024 * 1024;
const AFTER_ANY_FRAME = (1n << 64n) - 1n;
export function pixelLeaseCapacity(maxPixels: number): number {
  return maxPixels > 0 ? Math.min(MAX_LEASES, Math.floor(MAX_QUEUE_BYTES / maxPixels)) : 0;
}

/** Own the read cursor and grayscale pool independently of decoder computation
 * and output credit. A transferred lease can only be reused after its return. */
export async function runPixelIngress(port: MessagePort, { input, readerPath, enabled }: PixelIngressInit): Promise<void> {
  const send = (message: PixelIngressOutput, transfer?: ArrayBuffer[]) => port.postMessage(message, transfer);
  const { channels, bytesPerFrame } = input;
  const maxPixels = Math.floor(bytesPerFrame / channels);
  if (maxPixels <= 0 || channels < 1) throw new Error("invalid Pixels source dimensions");
  const capacity = pixelLeaseCapacity(maxPixels);
  if (!capacity) throw new Error("Pixels source exceeds the ingress pool byte limit");
  const reader = createRequire(import.meta.url)(readerPath) as VisionShmReader;
  const sourceBytes = new Uint8Array(bytesPerFrame);
  const handle = reader.open(input.shmName);
  const available: ArrayBuffer[] = [];
  let allocated = 0, epoch = 0;
  let nextSeq: bigint | undefined;
  let wake: (() => void) | undefined;
  const control = (message: PixelIngressControl) => {
    switch (message.kind) {
      case "epoch":
        epoch = message.epoch;
        enabled = message.enabled;
        // A later enable/profile must start after the last publication observed
        // at the fence. Only initial activation can seed from the latest frame.
        nextSeq = reader.latestSeq(handle) + 1n;
        break;
      case "release":
        available.push(message.buffer);
        break;
    }
    wake?.();
    wake = undefined;
  };
  port.on("message", control);
  try {
    for (;;) {
      if (!enabled) {
        const state = reader.readSeqInto(handle, sourceBytes, AFTER_ANY_FRAME);
        if (state && "closed" in state) break;
        // Poll the closed flag without copying pixels while disabled.
        await new Promise<void>(resolve => {
          const complete = () => {
            clearTimeout(timer);
            wake = undefined;
            resolve();
          };
          const timer = setTimeout(complete, 100);
          wake = complete;
        });
        continue;
      }
      if (allocated === capacity && !available.length) {
        await new Promise<void>(resolve => { wake = resolve; });
        continue;
      }
      const readStart = performance.now();
      const frame = nextSeq === undefined
        ? reader.readInto(handle, sourceBytes, 0n)
        : reader.readSeqInto(handle, sourceBytes, nextSeq);
      const readMs = performance.now() - readStart;
      if (!frame || "notYet" in frame) {
        await delay(2);
        continue;
      }
      if ("closed" in frame) break;
      if ("gone" in frame) {
        if (nextSeq !== undefined && frame.oldestSeq > nextSeq) {
          send({ kind: "overwritten", count: Number(frame.oldestSeq - nextSeq) });
          nextSeq = frame.oldestSeq;
        }
        await yieldTurn();
        continue;
      }
      nextSeq = frame.seq + 1n;
      const start = performance.now();
      let buffer = available.pop();
      if (!buffer) {
        buffer = new ArrayBuffer(maxPixels);
        allocated++;
      }
      const pixels = new Uint8Array(buffer, 0, frame.width * frame.height);
      const range = reducePixelRaster(sourceBytes, channels, pixels);
      send({ kind: "frame", epoch, buffer, source: frame, range,
        queuedAt: process.hrtime.bigint(), readMs, preprocessMs: performance.now() - start,
        leased: allocated - available.length }, [buffer]);
      // A burst can drain several retained SHM sequences without yielding to a
      // timer, but control and lease returns still get a turn between them.
      await yieldTurn();
    }
    send({ kind: "closed" });
  } finally {
    port.off("message", control);
    reader.close(handle);
  }
}
