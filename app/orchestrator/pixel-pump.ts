import { Worker } from "node:worker_threads";
import { makeMat } from "@lib/mat";
import { pixelLeaseCapacity, type PixelIngressControl, type PixelIngressFrame, type PixelIngressInit, type PixelIngressOutput } from "./pixel-ingress.js";
import type { RingParams } from "./ring-kernel.js";
import type { KernelFrame } from "./vision-kernel.js";
import type { VisionInit } from "./vision-worker-protocol.js";

type PixelPumpOptions = {
  ready(): boolean;
  process(frame: KernelFrame, ingress: PixelIngressFrame, queueMs: number): Promise<void>;
  overwritten(count: number): void;
  error(message: string): void;
  closed(): void;
};

/** Consume ordered raster leases in the kernel's existing sequential context.
 * The free-pool bound includes leases in both message ports and in process. */
export function startPixelPump(init: VisionInit, workerPath: string, options: PixelPumpOptions) {
  const [input] = init.pipes;
  const capacity = pixelLeaseCapacity(Math.floor(input.bytesPerFrame / input.channels));
  const pending: PixelIngressFrame[] = [];
  let params = init.params as RingParams;
  let enabled = false, epoch = 0;
  const context = () => {
    const role = params.roles?.[input.role];
    enabled = !!params.enabled && (!params.roles || !!role?.enabled);
    return JSON.stringify([enabled, role?.scanMode ?? params.scanMode ?? "ring",
      role?.profileRevision, role?.imageRevision, role?.targetSlot, role?.algorithm]);
  };
  let key = context();
  const workerData: { pixelIngress: PixelIngressInit } = {
    pixelIngress: { input, readerPath: init.readerPath, enabled },
  };
  const reader = new Worker(workerPath, { workerData });
  const post = (message: PixelIngressControl, transfer?: ArrayBuffer[]) => reader.postMessage(message, transfer);
  let stopped = false, readerClosed = false, processing = false, highWater = 0;

  function release(frame: PixelIngressFrame) {
    if (!stopped && !readerClosed) post({ kind: "release", buffer: frame.buffer }, [frame.buffer]);
  }
  function close() {
    if (stopped) return;
    stopped = true;
    pending.length = 0;
    void reader.terminate().catch(() => {});
  }
  function fail(message: string) {
    if (stopped) return;
    close();
    options.error(message);
  }
  function resume() {
    if (stopped || processing) return;
    if (!pending.length) {
      if (readerClosed) options.closed();
      return;
    }
    if (!options.ready()) return;
    processing = true;
    setImmediate(() => {
      if (stopped) return;
      const next = pending.shift();
      if (!next) {
        processing = false;
        resume();
        return;
      }
      void (async () => {
        try {
          const { source, range, buffer } = next;
          const queueMs = Number(process.hrtime.bigint() - next.queuedAt) / 1e6;
          const pixels = new Uint8Array(buffer, 0, source.width * source.height);
          await options.process({
            mat: makeMat(pixels, [source.height, source.width], 1),
            seq: Number(source.seq), seqExact: source.seq.toString(),
            deviceTimestamp: source.meta.deviceTimestamp === undefined ? undefined : Number(source.meta.deviceTimestamp),
            deviceTimestampExact: source.meta.deviceTimestamp?.toString(),
            systemTimestampExact: source.meta.systemTimestamp?.toString(),
            originX: source.originX, originY: source.originY, pixelRange: range,
          }, next, queueMs);
        } catch (error) {
          fail(String(error));
        } finally {
          release(next);
          processing = false;
          resume();
        }
      })();
    });
  }

  reader.on("message", (message: PixelIngressOutput) => {
    if (stopped) return;
    switch (message.kind) {
      case "frame":
        if (message.epoch !== epoch) { release(message); return; }
        pending.push(message);
        highWater = Math.max(highWater, message.leased);
        resume();
        break;
      case "overwritten":
        options.overwritten(message.count);
        break;
      case "closed":
        readerClosed = true;
        resume();
        break;
      case "error":
        fail(message.message);
        break;
    }
  });
  reader.on("error", error => fail(error.message));
  reader.on("exit", code => {
    if (!stopped && !readerClosed) fail(`Pixels ingress exited before closing (code ${code})`);
  });
  return {
    update(next: Record<string, unknown>) {
      const update = next as RingParams;
      params = {
        enabled: update.enabled ?? params.enabled,
        scanMode: update.scanMode ?? params.scanMode,
        roles: update.roles ?? params.roles,
      };
      const nextKey = context();
      if (nextKey === key || stopped) return;
      key = nextKey;
      epoch++;
      if (!readerClosed) post({ kind: "epoch", epoch, enabled });
      for (const frame of pending.splice(0)) release(frame);
      resume();
    },
    queue() {
      const sample = { depth: pending.length, highWater, capacity };
      highWater = pending.length;
      return sample;
    },
    resume,
    close,
  };
}
