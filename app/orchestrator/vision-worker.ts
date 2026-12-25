// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Per-session vision worker entry (its own electron build entry, spawned by
// vision-worker-host.ts): the session-agnostic host owning SHM I/O (reader addon),
// framing, and the MessagePort transport; the pixel work is a VisionKernel dispatched by
// params.kind. READ-ONLY SHM (reader.open only, never touches the broker/gate); one frame
// at a time, awaited sequentially, so a kernel step is naturally non-reentrant.
// spec: docs/spec/orchestration/vision.md#vision-worker

import { createPhaseKernel } from "@modules/mirror-link/optical-detector";
import { pumpLatestFrames } from "./vision-pump.js";
import { kernelTransport, type KernelTransport } from "./vision-kernels.js";
import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { makeMat } from "@lib/mat";
import type { Mat } from "core/Vision";
import type { KernelFactory, VisionKernel, FrameSet } from "./vision-kernel.js";
import type { CheckerDecoderParams, CheckerValues } from "@lib/checker-decoder.js";
import type {
  DerivedFrame,
  PipeInput,
  VisionInit,
  VisionCheckerCapture,
  VisionResult,
  VisionWorkerIn,
} from "./vision-worker-protocol.js";
import { createTemplateMatchKernel } from "./template-match-kernel.js";
import { createTileMatchKernel } from "./tile-match-kernel.js";
import { createDisplayKernel } from "./display-kernel.js";
import { createRingKernel } from "./ring-kernel.js";
import { createCheckerKernel } from "@modules/calibrate-intrinsic/vision";
import { CheckerFrameBuffer } from "./checker-frame-buffer.js";
import { createCheckerKernel as createMirrorCheckerKernel } from "./checker-kernel.js";
import { pixelLeaseCapacity, runPixelIngress, type PixelIngressInit } from "./pixel-ingress.js";
import { startPixelPump } from "./pixel-pump.js";
import type { VisionShmReader } from "./vision-shm-reader.js";

/** Kernel registry — keyed by `params.kind`. `template-match` is the generic
 *  needle-into-haystack correlator (disparity-scope spawns two); `display`
 *  serves manual-control; `checker` serves intrinsic calibration; `ring` reads
 *  mirror-link's optical ring code (mirror-link spawns two `template-match`
 *  workers of its own for the shared vergence loop); `tile-match` finds a fovea
 *  and its tiles in the wide view for calibrate-drift. */
const KERNELS: Record<string, KernelFactory> = {
  "template-match": createTemplateMatchKernel,
  "tile-match": createTileMatchKernel,
  display: createDisplayKernel,
  checker: createCheckerKernel,
  ring: createRingKernel,
  "mirror-checker": createMirrorCheckerKernel,
  "snake-phase": createPhaseKernel,
};

/** Idle backoff when no pipe produced a new frame (yield-loop, ~1-3ms). */
const BACKOFF_MS = 2;
const REPLACED_WITHIN_MS = 1000;

const requireHere = createRequire(import.meta.url);
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type OpenPipe = {
  input: PipeInput;
  handle: unknown;
  buffer: Uint8Array;
  checker?: CheckerFrameBuffer;
  lastSeq: bigint;
  /** When its ring was first seen closed. */
  closedAt: number;
};

const port = parentPort;
if (!port) throw new Error("vision-worker must run as a worker_thread");

let running = false;
const resultSentAt: number[] = [];
let pixelPump: ReturnType<typeof startPixelPump> | undefined;
let packResults: ((values: Record<string, unknown>, transfer?: ArrayBuffer[]) => Record<string, unknown>) | undefined;
let pixelStatsTimer: NodeJS.Timeout | undefined;
const resultCredit = () => resultSentAt.length < (pixelPump ? 2 : 1);
let kernel: VisionKernel | null = null;
let transport: KernelTransport = {};
let checkerParams: Partial<CheckerDecoderParams> = {};

function updateCheckerParams(params: Record<string, unknown>): void {
  checkerParams = { ...checkerParams, ...params };
  for (const pipe of pipes) {
    const options = checkerParams.roles?.[pipe.input.role];
    if (!checkerParams.enabled || !options || options.enabled === false ||
        options.contextId !== pipe.checker?.contextId) pipe.checker?.clear();
  }
}
let addon: VisionShmReader | null = null;
let pipes: OpenPipe[] = [];

// --- self-meter (VisionInit.meterName) -------------------------------------
// Kernel busy time, per-role input counts, latest-wins SKIPS as drops (ring
// seq gaps = frames the kernel never saw), result rate + max result gap.
// Cumulative counts; rates/utilization are per-report-interval deltas.
const STATS_INTERVAL_MS = 1000;
let meterName: string | null = null;
const meter = {
  startedAt: 0,
  busyMs: 0,
  inputs: new Map<string, number>(),
  dropsTotal: 0,
  results: 0,
  // per-interval baselines
  lastReportAt: 0,
  lastBusyMs: 0,
  lastInputs: new Map<string, number>(),
  lastDrops: 0,
  lastResults: 0,
  lastResultAt: 0,
  maxResultGapMs: 0,
  serviceMs: 0,
  maxServiceMs: 0,
};
const phases = {
  shmReadMs: [] as number[],
  rasterMs: [] as number[],
  queueMs: [] as number[],
  kernelMs: [] as number[],
  packAndPostMs: [] as number[],
  hostServiceMs: [] as number[],
  ackRoundTripMs: [] as number[],
};
let shmRetries = 0;

function reportStats(now: number, scheduled = false): void {
  if (!meterName || (!scheduled && now - meter.lastReportAt < STATS_INTERVAL_MS)) return;
  const dt = (now - meter.lastReportAt) / 1000;
  const inputs: Record<string, { count: number; ratePerSec: number }> = {};
  for (const [role, count] of meter.inputs) {
    inputs[role] = {
      count,
      ratePerSec: (count - (meter.lastInputs.get(role) ?? 0)) / dt,
    };
    meter.lastInputs.set(role, count);
  }
  port!.postMessage({
    kind: "stats",
    workload: {
      name: meterName,
      window: { startedAt: meter.startedAt, snapshotAt: now, uptimeMs: now - meter.startedAt },
      utilization: Math.min(1, (meter.busyMs - meter.lastBusyMs) / (now - meter.lastReportAt)),
      busyMs: meter.busyMs,
      inputs,
      outputs: {
        result: {
          count: meter.results,
          ratePerSec: (meter.results - meter.lastResults) / dt,
          maxIntervalMs: meter.maxResultGapMs,
          ...(meter.results && { serviceMs: { count: meter.results, mean: meter.serviceMs / meter.results, max: meter.maxServiceMs } }),
        },
      },
      drops: {
        total: meter.dropsTotal,
        ratePerSec: (meter.dropsTotal - meter.lastDrops) / dt,
        byReason: pixelPump ? { "shm-overwritten": meter.dropsTotal } : {},
      },
      ...(pixelPump && {
        pixelIngress: pixelPump.queue(),
        pixelStages: {
          shmRetries,
          ...Object.fromEntries(Object.entries(phases).map(([name, values]) => {
            const ordered = values.splice(0).sort((a, b) => a - b);
            const percentile = (p: number) => ordered[Math.ceil(ordered.length * p) - 1] ?? 0;
            return [name, { samples: ordered.length, p50: percentile(.5),
              p95: percentile(.95), p99: percentile(.99), max: percentile(1) }];
          })),
        },
      }),
    },
  });
  meter.lastReportAt = now;
  meter.lastBusyMs = meter.busyMs;
  meter.lastDrops = meter.dropsTotal;
  meter.lastResults = meter.results;
  meter.maxResultGapMs = 0;
}

function fail(message: string): void {
  port!.postMessage({ kind: "error", message });
}

function start(init: VisionInit): void {
  const kind = String((init.params as { kind?: unknown }).kind ?? "");
  const factory = KERNELS[kind];
  if (!factory) {
    fail(`unknown vision kernel: ${kind}`);
    return;
  }
  kernel = factory(init.params);
  transport = kernelTransport(kind);
  packResults = transport.codec?.packer();
  meterName = init.meterName ?? null;
  meter.startedAt = meter.lastReportAt = Date.now();
  running = true;
  const input = init.pipes.length === 1 ? init.pipes[0] : undefined;
  if (transport.pump === "ordered" && input && pixelLeaseCapacity(Math.floor(input.bytesPerFrame / input.channels))) {
    const { role } = input;
    try {
      pixelPump = startPixelPump(init, fileURLToPath(import.meta.url), {
        ready: resultCredit,
        process: async (frame, ingress, queueMs) => {
          meter.inputs.set(role, (meter.inputs.get(role) ?? 0) + 1);
          if (meterName) {
            shmRetries += ingress.source.retries;
            phases.shmReadMs.push(ingress.readMs);
            phases.rasterMs.push(ingress.preprocessMs);
            phases.queueMs.push(queueMs);
          }
          await processFrames({ [role]: frame });
        },
        overwritten: count => { meter.dropsTotal += count; },
        error: message => { fail(message); cleanup(); },
        closed: () => {
          if (resultSentAt.length) return;
          const now = Date.now();
          if (now > meter.lastReportAt) reportStats(now, true);
          cleanup();
        },
      });
      if (meterName) pixelStatsTimer = setInterval(() => reportStats(Date.now(), true), STATS_INTERVAL_MS);
    } catch (error) {
      fail(`Pixels ingress start failed: ${String(error)}`);
      cleanup();
    }
    return;
  }
  try {
    addon = requireHere(init.readerPath) as VisionShmReader;
  } catch (e) {
    fail(`reader addon load failed: ${(e as Error).message}`);
    cleanup();
    return;
  }
  pipes = init.pipes.map(openPipe);
  if (transport.retainFrames) updateCheckerParams(init.params);
  void pump();
}

function openPipe(input: PipeInput): OpenPipe {
  const buffer = new Uint8Array(input.bytesPerFrame);
  return {
    input,
    handle: addon!.open(input.shmName),
    buffer,
    checker: transport.retainFrames ? new CheckerFrameBuffer(buffer) : undefined,
    lastSeq: 0n,
    closedAt: 0,
  };
}

/** Follows a replaced node to its new ring. */
function setInput(next: PipeInput): void {
  const at = pipes.findIndex(({ input }) => input.role === next.role);
  if (at < 0) return fail(`input ${next.role} was replaced and this worker cannot follow it`);
  try { addon!.close(pipes[at]!.handle); } catch { /* already gone */ }
  pipes[at] = openPipe(next);
}

/** Read every pipe once; return the frames new since last tick (latest-wins). */
function readFrames(): FrameSet | "closed" {
  const frames: FrameSet = {};
  for (const pipe of pipes) {
    const destination = pipe.checker?.destination ?? pipe.buffer;
    const r = addon!.readInto(pipe.handle, destination, pipe.lastSeq);
    if (r === null) continue;
    if ("closed" in r) {
      // Its node ended or was replaced; the host names the new ring, or stops us.
      pipe.closedAt ||= Date.now();
      if (Date.now() - pipe.closedAt < REPLACED_WITHIN_MS) continue;
      fail(`the ring of input ${pipe.input.role} closed and nothing replaced it`);
      return "closed";
    }
    // Meter: consumed one frame; seq gaps = frames latest-wins skipped while
    // the kernel was busy (the throughput-loss signal for a kernel-bound app).
    const role = pipe.input.role;
    // A fresh input supersedes the previous successful result. Failed or torn
    // reads target the other buffer and cannot corrupt its bytes.
    pipe.checker?.clear();
    meter.inputs.set(role, (meter.inputs.get(role) ?? 0) + 1);
    if (pipe.lastSeq > 0n && r.seq > pipe.lastSeq + 1n)
      meter.dropsTotal += Number(r.seq - pipe.lastSeq - 1n);
    pipe.lastSeq = r.seq;
    const len = r.width * r.height * pipe.input.channels;
    const view = new Uint8Array(destination.buffer, destination.byteOffset, len);
    frames[pipe.input.role] = {
      mat: makeMat(view, [r.height, r.width], pipe.input.channels),
      seq: Number(r.seq),
      seqExact: r.seq.toString(),
      deviceTimestampExact: r.meta.deviceTimestamp?.toString(),
      systemTimestampExact: r.meta.systemTimestamp?.toString(),
      originX: r.originX,
      originY: r.originY,
      deviceTimestamp: r.meta.deviceTimestamp !== undefined ? Number(r.meta.deviceTimestamp) : undefined,
    };
  }
  return frames;
}

// OWNERSHIP RULE for postResult's zero-copy transfer: every frame a kernel
// emits is a FRESH Vision-call output (slice/diff/heatmap/wrapPerspective/cvtColor —
// audited across all four kernels), uniquely owned by this worker and never a
// view over a reused pipe read buffer. On the electron (V8_MEMORY_CAGE) build
// those are ordinary process-owned ArrayBuffers → transfer them directly. On
// a plain-node run (vitest) the non-cage Mat converter returns EXTERNALIZED
// (native-owned) ArrayBuffers, which postMessage cannot detach — keep the
// copying fallback there. The alias/shape guards below keep the rule safe if
// a future kernel ever emits a passthrough view.
const canTransferNative = !!process.versions.electron;

/** Post kernel output frames: zero-copy transfer where ownership is provable
 *  (see rule above), copying fallback otherwise. */
function postResult(values: Record<string, unknown>, mats: { name: string; mat: Mat<Uint8Array> }[]): void {
  const transfer: ArrayBuffer[] = [];
  const derived: DerivedFrame[] = mats.map(({ name, mat }) => {
    const [h = 0, w = 0] = mat.shape;
    // Direct transfer requires: electron (cage) build, the mat spans its
    // WHOLE buffer (consumers assume offset 0), the buffer is not a reused
    // pipe read buffer, and it isn't already queued for transfer (two mats
    // sharing one buffer must fall back to a copy for the second).
    const whole = mat.byteOffset === 0 && mat.byteLength === mat.buffer.byteLength;
    const aliasesRead = pipes.some((p) => p.buffer.buffer === mat.buffer);
    const owned =
      canTransferNative && whole && !aliasesRead &&
      !transfer.includes(mat.buffer as ArrayBuffer);
    const buffer = owned
      ? (mat.buffer as ArrayBuffer)
      : (mat.buffer.slice(mat.byteOffset, mat.byteOffset + mat.byteLength) as ArrayBuffer);
    transfer.push(buffer);
    return { name, buffer, width: w, height: h, channels: mat.channels };
  });
  const msg: VisionResult = {
    kind: "result",
    seq: typeof values.seq === "number" ? values.seq : undefined,
    deviceTimestamp: typeof values.deviceTimestamp === "number" ? values.deviceTimestamp : undefined,
    values: packResults ? packResults(values, transfer) : values,
    frames: derived,
    ...(pixelPump && meterName && { timeHostService: true as const }),
  };
  const sentAt = performance.now();
  try {
    port!.postMessage(msg, transfer);
  } catch (error) {
    // The host never saw this message: start the next from a full value.
    packResults = transport.codec?.packer();
    throw error;
  }
  // Message callbacks cannot deliver the ACK until this turn has returned.
  if (transport.credited) resultSentAt.push(sentAt);
}

async function processFrames(read: FrameSet): Promise<void> {
  if (!kernel) return;
  try {
    const t0 = performance.now();
    const out = await kernel.process(read);
    const kernelMs = performance.now() - t0;
    meter.busyMs += kernelMs;
    if (pixelPump && meterName) phases.kernelMs.push(kernelMs);
    if (!out) return;
    if (transport.retainFrames) {
      for (const [role, readout] of Object.entries(out.values as CheckerValues)) {
        const frame = read[role];
        const pipe = pipes.find(pipe => pipe.input.role === role);
        if (frame && readout) pipe?.checker?.hold(frame, readout);
      }
    }
    const start = performance.now();
    postResult(out.values, out.frames);
    if (pixelPump && meterName) phases.packAndPostMs.push(performance.now() - start);
    const now = Date.now();
    if (meter.lastResultAt > 0)
      meter.maxResultGapMs = Math.max(meter.maxResultGapMs, now - meter.lastResultAt);
    meter.lastResultAt = now;
    meter.results++;
    meter.serviceMs += kernelMs;
    meter.maxServiceMs = Math.max(meter.maxServiceMs, kernelMs);
  } catch (e) {
    fail(`vision step failed: ${(e as Error).message}`);
  }
}

async function pump(): Promise<void> {
  await pumpLatestFrames<FrameSet>({
    running: () => running,
    ready: resultCredit,
    read: () => {
      try { return readFrames(); }
      catch (e) {
        fail(`read failed: ${(e as Error).message}`);
        return "closed";
      }
    },
    hasFrame: (frames) => Object.keys(frames).length > 0,
    process: processFrames,
    tick: () => reportStats(Date.now()),
    delay,
    idleMs: BACKOFF_MS,
  });
  cleanup();
}

function cleanup(): void {
  running = false;
  if (pixelStatsTimer) clearInterval(pixelStatsTimer);
  pixelStatsTimer = undefined;
  pixelPump?.close();
  pixelPump = undefined;
  packResults = undefined;
  resultSentAt.length = 0;
  kernel?.dispose();
  kernel = null;
  checkerParams = {};
  if (addon) for (const pipe of pipes) try { addon.close(pipe.handle); } catch { /* already gone */ }
  pipes = [];
}

const { pixelIngress } = (workerData ?? {}) as { pixelIngress?: PixelIngressInit };
if (pixelIngress) {
  void runPixelIngress(port, pixelIngress).catch(error => fail(`Pixels ingress failed: ${String(error)}`));
} else port.on("message", (msg: VisionWorkerIn) => {
  switch (msg.kind) {
    case "init":
      if (!running) start(msg);
      break;
    case "input":
      setInput(msg.pipe);
      break;
    case "result-ack": {
      const sentAt = resultSentAt.shift();
      if (msg.requestFullLayout) packResults = transport.codec?.packer();
      if (pixelPump && meterName && sentAt !== undefined) {
        phases.ackRoundTripMs.push(performance.now() - sentAt);
        if (msg.hostServiceMs !== undefined) phases.hostServiceMs.push(msg.hostServiceMs);
      }
      pixelPump?.resume();
      break;
    }
    case "params":
      if (transport.retainFrames) updateCheckerParams(msg.params);
      kernel?.setParams(msg.params);
      pixelPump?.update(msg.params);
      break;
    case "checker-capture": {
      const pipe = pipes.find(pipe => pipe.input.role === msg.role);
      const sample = running ? pipe?.checker?.capture(msg.role, msg.contextId, msg.seqExact) ?? null : null;
      const response: VisionCheckerCapture = { kind: msg.kind, requestId: msg.requestId, sample };
      if (sample) port.postMessage(response, [sample.pixels.buffer as ArrayBuffer]);
      else port.postMessage(response);
      break;
    }
    case "stop":
      if (pixelPump) cleanup();
      else running = false; // pump() falls through to cleanup on its next lap
      break;
  }
});
