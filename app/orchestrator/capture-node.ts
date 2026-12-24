// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Capture node host: spawns the capture worker, connects its streams per shot,
// meters the bursts and owns the `capture/<session>` graph row.
// spec: docs/spec/orchestration/capture-recording.md#capture-node

import { Worker, type TransferListItem } from "node:worker_threads";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerWorkload } from "./metering.js";
import { registerGraphWiring } from "./graph-topology.js";
import type { GraphEdge } from "@lib/orchestrator/graph-contract.js";
import { readerAddonPath } from "./vision-worker-host.js";
import { report } from "./diagnostics.js";
import type { FramePayload, Serializable } from "@lib/orchestrator/protocol.js";
import type { PreviewCapture } from "@lib/capture-preview";
import type { CaptureAccessories } from "./accessories.js";
import type {
  CaptureIn,
  CaptureOut,
  CapturePlan,
  CaptureStreams,
  CaptureWorkerData,
  Rect,
} from "./capture-worker.js";

export type { CapturePlan, CaptureStreamInit, CaptureCenterInit, CaptureStreams } from "./capture-worker.js";

/** One triple shot: L/R stacks warped by their homographies, the center sliced by `rect`. */
export interface CaptureShot {
  reset: boolean;
  indexed: boolean;
  stackCount: number;
  burstTimeoutMs?: number;
  H_L: number[];
  H_R: number[];
  rect: Rect;
  /** Per stream, the earliest frame timestamp the shot may use. */
  notBeforeNs?: Record<"left" | "right" | "center", bigint>;
  meta: { wide?: Serializable; fovea: Serializable; left: Serializable; right: Serializable };
}

/** One single-camera shot: the stack is held unwarped under `resource`. */
export interface CaptureSingleShot {
  reset: boolean;
  indexed: boolean;
  stackCount: number;
  burstTimeoutMs?: number;
  resource: string;
  meta: { wide?: Serializable; single: Serializable };
}

export function planOf(shot: CaptureShot | CaptureSingleShot): CapturePlan {
  const { reset, indexed, stackCount, burstTimeoutMs } = shot;
  const base = { reset, indexed, stackCount, burstTimeoutMs, wide: shot.meta.wide };
  if ("resource" in shot)
    return { ...base, stacks: [{ stream: "single", resource: shot.resource, meta: shot.meta.single }] };
  return {
    ...base,
    metaOnly: { fovea: shot.meta.fovea },
    center: { stream: "center", rect: shot.rect },
    stacks: [
      { stream: "left", resource: "left", H: shot.H_L, meta: shot.meta.left },
      { stream: "right", resource: "right", H: shot.H_R, meta: shot.meta.right },
    ],
    diff: ["left", "right"],
    ...(shot.notBeforeNs && { notBeforeNs: shot.notBeforeNs }),
  };
}

/** Connect the shot's streams (producers start) and return their release. */
export type AcquireStreams = () => { streams: CaptureStreams; release: () => void };

export interface CaptureNodeOptions {
  /** Graph node id: `capture/<session>`. */
  id: string;
  /** Stream name → pipe id, for the graph edges. A `center` stream is 8-bit and lossy. */
  graphInputs: Record<string, string>;
  acquireStreams: AcquireStreams;
  /** Test seam: the bundled worker file. */
  workerFile?: string;
}

export interface CaptureNodeHandle {
  readonly id: string;
  /** Run one shot; resolves with the resource → metadata manifest. */
  capture(plan: CapturePlan, unpublished?: true): Promise<Record<string, Serializable>>;
  /** Hold already-displayed pixels without reading any pipe. */
  stagePreview(capture: PreviewCapture, unpublished?: true): Promise<Record<string, Serializable>>;
  /** Promote the prepared resources once their attachments are ready. */
  publishPending(png16?: true, accessories?: CaptureAccessories): Promise<Record<string, Serializable>>;
  /** One held resource as 8-bit pixels, or null. */
  getPreview(resource: string, index?: number): Promise<FramePayload | null>;
  /** Persist the held resources to `path` and clear them. */
  save(path: string, format: string, png16?: true): Promise<void>;
  discard(unpublished?: true): Promise<void>;
  stop(): Promise<void>;
}

const requireHere = createRequire(import.meta.url);
const bundledWorker = (): string => join(dirname(fileURLToPath(import.meta.url)), "capture-worker.js");

export function createCaptureNode(options: CaptureNodeOptions): CaptureNodeHandle {
  const { id, graphInputs, acquireStreams } = options;
  const ports = Object.keys(graphInputs);
  const edges: GraphEdge[] = Object.entries(graphInputs).map(([port, from]) => port === "center"
    ? { from, to: id, port, type: { kind: "frame", pixelFormat: "bgra", dtype: "U8" }, lossy: true }
    : { from, to: id, port, type: { kind: "frame", pixelFormat: "sensor", dtype: "U16" }, lossy: false });
  const unregisterWiring = registerGraphWiring({
    nodes: [{ id, kind: "capture", output: null, transport: "sink" }],
    edges,
  });
  const meter = registerWorkload(id, { inputs: ports, outputs: ["captured", "stackMs"] });

  const workerData: CaptureWorkerData = {
    capture: true,
    visionEntry: requireHere.resolve("core/Vision"),
    readerPath: readerAddonPath(),
  };
  const worker = new Worker(options.workerFile ?? bundledWorker(), { workerData });
  const post = (m: CaptureIn, transfer?: TransferListItem[]): void => worker.postMessage(m, transfer);

  type Run = { resolve(m: Record<string, Serializable>): void; reject(e: Error): void; release(): void; released: boolean };
  let runId = 0;
  let reqId = 0;
  const pendingRuns = new Map<number, Run>();
  const pendingReqs = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();

  function releaseRun(run: Run | undefined): void {
    if (!run || run.released) return;
    run.released = true;
    try {
      run.release();
    } catch (e) {
      report("capture-node", `stream release failed: ${(e as Error).message}`);
    }
  }
  const takeRun = (id: number): Run | undefined => {
    const run = pendingRuns.get(id);
    pendingRuns.delete(id);
    releaseRun(run);
    return run;
  };
  const settleReq = (id: number, value: unknown): void => {
    pendingReqs.get(id)?.resolve(value);
    pendingReqs.delete(id);
  };
  const ingest = (bursts: Record<string, number>) => {
    for (const [port, n] of Object.entries(bursts)) meter.ingest(port, n ?? 0);
  };

  worker.on("message", (msg: CaptureOut) => {
    switch (msg.type) {
      case "reading-done":
        // The burst is copied out: park the producers before the stack math finishes.
        return releaseRun(pendingRuns.get(msg.runId));
      case "captured": {
        const run = takeRun(msg.runId);
        ingest(msg.bursts);
        meter.emit("captured", 1);
        meter.emit("stackMs", Math.round(msg.stackMs));
        return run?.resolve(msg.manifest);
      }
      case "progress": {
        const parts = Object.entries(msg.delivered)
          .map(([port, n]) => `${port} ${n ?? 0}/${port === "center" ? 1 : msg.expected}`)
          .join(", ");
        return console.info(`[capture-node] capture ${msg.runId} progress — ${parts}`);
      }
      case "staged":
      case "published":
        return settleReq(msg.reqId, msg.manifest);
      case "preview":
        return settleReq(msg.reqId, msg.payload);
      case "saved":
      case "discarded":
        return settleReq(msg.reqId, undefined);
      case "error": {
        const err = Object.assign(new Error(msg.message), { stack: msg.stack, ...(msg.code && { code: msg.code }) });
        if (msg.runId !== undefined) {
          const run = takeRun(msg.runId);
          if (msg.bursts) ingest(msg.bursts);
          run?.reject(err);
        } else if (msg.reqId !== undefined) {
          pendingReqs.get(msg.reqId)?.reject(err);
          pendingReqs.delete(msg.reqId);
        } else report("capture-node", err.message);
      }
    }
  });
  let stopped = false;
  let disposed = false;
  function stopRequests(err: Error): void {
    stopped = true;
    for (const run of pendingRuns.values()) {
      releaseRun(run);
      run.reject(err);
    }
    pendingRuns.clear();
    for (const req of pendingReqs.values()) req.reject(err);
    pendingReqs.clear();
  }
  worker.on("error", (err) => {
    report("capture-node", err.message);
    stopRequests(err);
  });
  worker.on("exit", (code) => {
    if (stopped) return;
    const error = new Error(`capture worker exited with code ${code}`);
    report("capture-node", error.message);
    stopRequests(error);
  });

  function request<T>(build: (reqId: number) => CaptureIn): Promise<T> {
    if (stopped) return Promise.reject(new Error("capture node stopped"));
    const rid = ++reqId;
    return new Promise<T>((resolve, reject) => {
      pendingReqs.set(rid, { resolve: resolve as (v: unknown) => void, reject });
      try {
        post(build(rid));
      } catch (error) {
        pendingReqs.delete(rid);
        reject(error);
      }
    });
  }

  return {
    id,
    capture(plan, unpublished) {
      if (stopped) return Promise.reject(new Error("capture node stopped"));
      const rid = ++runId;
      const acquired = acquireStreams();
      return new Promise((resolve, reject) => {
        const run: Run = { resolve, reject, release: acquired.release, released: false };
        pendingRuns.set(rid, run);
        try {
          post({ type: "capture", runId: rid, streams: acquired.streams, plan, unpublished });
        } catch (error) {
          takeRun(rid);
          reject(error);
        }
      });
    },
    getPreview: (resource, index) => request((reqId) => ({ type: "getPreview", reqId, resource, index })),
    stagePreview: (capture, unpublished) => request((reqId) => ({ type: "stagePreview", reqId, capture, unpublished })),
    publishPending: (png16, accessories) => request((reqId) => ({ type: "publishPending", reqId, png16, accessories })),
    save: (path, format, png16) => request((reqId) => ({ type: "save", reqId, path, format, png16 })),
    discard: (unpublished) => request((reqId) => ({ type: "discard", reqId, unpublished })),
    async stop() {
      if (disposed) return;
      disposed = true;
      stopRequests(new Error("capture node stopped"));
      try {
        await worker.terminate();
      } finally {
        meter.dispose();
        unregisterWiring();
      }
    },
  };
}
