// How long the host withheld the processor from this process: a thread of
// its own wakes every millisecond and tells of each wake that came late.
import { Worker } from "node:worker_threads";
import { steadyNowNs } from "core";

const LATE_MS = 5, WITHIN_MS = 300;

/** The stall a stream survives by default: a case flown while the machine withheld the processor longer proves nothing. */
export const SURVIVED_STALL_MS = 60;
/** What it leaves behind: the clock model's window, and most of the reserve's memory. */
export const FORGOTTEN_MS = 20_000;

const PROBE = `
const { parentPort, workerData } = require("node:worker_threads");
const cell = new Int32Array(new SharedArrayBuffer(4));
for (let last = performance.now(); ; ) {
  Atomics.wait(cell, 0, 0, 1);
  const now = performance.now(), lateMs = now - last - 1;
  if (lateMs > workerData) parentPort.postMessage(lateMs);
  last = now;
}`;

/** The exit code of a run that failed while the host withheld the processor: the runner flies it again. */
export const HOST_BUSY = 75;

/** `lateMs`: the shortest late wake that counts. */
export function watchHost(lateMs = LATE_MS) {
  const late: { atMs: number; ms: number }[] = [];
  const nowMs = () => Number(steadyNowNs()) / 1e6;
  const worker = new Worker(PROBE, { eval: true, workerData: lateMs });
  worker.on("message", (ms: number) => late.push({ atMs: nowMs(), ms }));
  worker.unref();
  return {
    /** The most processor time withheld within any WITHIN_MS since `sinceMs`, ms. */
    worst: (sinceMs: number) =>
      Math.max(0, ...late.filter((a) => a.atMs >= sinceMs).map((a) =>
        late.reduce((sum, b) => sum + (b.atMs >= a.atMs && b.atMs < a.atMs + WITHIN_MS ? b.ms : 0), 0))),
    nowMs,
    close: () => worker.terminate(),
  };
}
