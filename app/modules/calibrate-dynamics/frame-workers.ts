// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Orchestrator side of the Mirror Dynamics frame workers: one thread for
// the left fovea and the wide view, one for the right. Frames travel in
// shared memory; a frame not already shared is copied once into a pooled
// shared buffer, handed back when its result returns.
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Mat } from "core/Vision";
import { report } from "@orchestrator/diagnostics";
import { imageMat, sharedPixels, type EvidenceFrame, type FrameAnalyzer, type FrameOps, type FrameResult, type View, type ViewSize,
  type WorkIn, type WorkOut } from "./frame-work";
import type { Zoom } from "./procedure";
import type { DynamicsRaster } from "./types";

/** The bundled worker, next to the orchestrator bundle (see vision-worker-host.ts for why not `new URL`). */
export const frameWorkerPath = () => join(dirname(fileURLToPath(import.meta.url)), "calibrate-dynamics-frame-worker.js");

const THREAD_OF: Record<View, 0 | 1> = { L: 0, C: 0, R: 1 };

export function createFrameWorkers(views: Partial<Record<View, ViewSize>>, file = frameWorkerPath()): FrameAnalyzer {
  const threads = [new Worker(file), new Worker(file)];
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; held?: { view: View; pixels: Uint16Array } }>();
  const pools: Partial<Record<View, Uint16Array[]>> = {};
  let nextId = 0, closed = false;
  const marks = threads.map(thread => thread.performance.eventLoopUtilization());
  const fail = (error: Error) => {
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  for (const [i, thread] of threads.entries()) {
    thread.postMessage({ kind: "init", views: Object.fromEntries(Object.entries(views).filter(([v]) => THREAD_OF[v as View] === i)) } satisfies WorkIn);
    thread.on("message", (out: WorkOut) => {
      const p = pending.get(out.id);
      if (!p) return;
      pending.delete(out.id);
      if (p.held) (pools[p.held.view] ??= []).push(p.held.pixels);
      if (out.kind === "error") p.reject(new Error(out.message));
      else p.resolve(out.kind === "result" ? out.result : imageMat(out.frame));
    });
    thread.on("error", error => {
      report("calibrate-dynamics", "Frame worker failed: " + error.message, "error");
      fail(error);
    });
    thread.on("exit", code => { if (!closed) fail(new Error(`Frame worker exited (${code})`)); });
  }
  const ask = <T>(view: View, message: WorkIn, held?: { view: View; pixels: Uint16Array }) => new Promise<T>((resolve, reject) => {
    if (closed) { reject(new Error("Frame workers closed")); return; }
    pending.set((message as { id: number }).id, { resolve: resolve as (v: unknown) => void, reject, held });
    threads[THREAD_OF[view]].postMessage(message);
  });
  return {
    run(view, raster, ops: FrameOps) {
      let pixels = raster.pixels, held: { view: View; pixels: Uint16Array } | undefined;
      if (!(pixels.buffer instanceof SharedArrayBuffer)) {
        const pool = pools[view] ??= [];
        let copy = pool.pop();
        if (!copy || copy.length !== pixels.length) copy = sharedPixels(pixels.length);
        copy.set(pixels);
        pixels = copy;
        held = { view, pixels: copy };
      }
      const shared: DynamicsRaster = { width: raster.width, height: raster.height, max: raster.max, pixels };
      return ask<FrameResult>(view, { kind: "run", id: nextId++, view, raster: shared, ops }, held);
    },
    beginSweep(view, zoom: Zoom | null) { threads[THREAD_OF[view]].postMessage({ kind: "beginSweep", view, zoom } satisfies WorkIn); },
    beginBatch(view) { threads[THREAD_OF[view]].postMessage({ kind: "beginBatch", view } satisfies WorkIn); },
    load() {
      return threads.map((thread, i) => {
        const now = thread.performance.eventLoopUtilization();
        const since = thread.performance.eventLoopUtilization(now, marks[i]);
        marks[i] = now;
        return since.utilization;
      });
    },
    frame: (view, which: EvidenceFrame) => ask<Mat<Uint8Array> | undefined>(view, { kind: "evidenceFrame", id: nextId++, view, which }),
    close() {
      if (closed) return;
      closed = true;
      fail(new Error("Frame workers closed"));
      for (const view of Object.keys(pools) as View[]) delete pools[view];
      for (const thread of threads) void thread.terminate();
    },
  };
}
