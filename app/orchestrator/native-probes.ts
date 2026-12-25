// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Native pipe workloads come from the graph's report. Non-pipe native
// handles and workers can register independent workload probes.
// spec: docs/spec/orchestration/orchestrator-runtime.md#native-probes

import type { Row } from "./graph.js";
import type { CopyStat, DispatchStat, FrameAgeStat, QueueStat, WorkloadSnapshot } from "@lib/orchestrator/stats.js";

/** A native probe batch — a set of workload snapshots keyed by name, read at
 *  snapshot time. Returns `{}` when its threads are idle (no stale rows). */
export type NativeProbeSource = () => Record<string, WorkloadSnapshot | NativeMeter>;

/** The flat meter of a native object that is no graph node. */
export interface NativeMeter {
  name: string;
  uptimeMs: number;
  utilization: number;
  busyMs: number;
  dropTotal: number;
  inputs: WorkloadSnapshot["inputs"];
  outputs: WorkloadSnapshot["outputs"];
}

const sources = new Set<NativeProbeSource>();

/** Register a native probe batch; returns a disposer (call on teardown). */
export function registerNativeProbe(source: NativeProbeSource): () => void {
  sources.add(source);
  return () => sources.delete(source);
}

/** Coerce a probe row to the FULL `WorkloadSnapshot` schema. A malformed row
 *  (a flat `uptimeMs`/`dropTotal` shape with no `window`/`drops`) must never
 *  crash `perfSnapshot` — a `.ratePerSec` of undefined blanks the graph and
 *  fails export. Extra fields (e.g. multi-KCF `targets`) pass through
 *  untouched. */
export function normalizeProbeRow(row: WorkloadSnapshot | NativeMeter): WorkloadSnapshot {
  const r = row as WorkloadSnapshot &
    Partial<{ uptimeMs: number; dropTotal: number }>;
  const uptimeMs = r.window?.uptimeMs ?? r.uptimeMs ?? 1;
  const total = r.drops?.total ?? r.dropTotal ?? 0;
  // FIFO queue stats: the undistort
  // brick's snapshot carries `queue: {depth, highWater, capacity}`; Leaky
  // bricks omit it. Pass it through ONLY when fully well-formed — a partial /
  // malformed row must degrade to `queue` absent, never blank the graph (same
  // defensive contract as the `drops`/`window` normalization above).
  const queue = normalizeQueue(r.queue);
  return {
    ...r,
    window: r.window ?? { startedAt: 0, snapshotAt: 0, uptimeMs },
    utilization: r.utilization ?? 0,
    busyMs: r.busyMs ?? 0,
    inputs: r.inputs ?? {},
    outputs: r.outputs ?? {},
    drops: r.drops ?? {
      total,
      ratePerSec: uptimeMs > 0 ? total / (uptimeMs / 1000) : 0,
      byReason: {},
    },
    // Overrides any malformed `queue` swept in by `...r` (present → undefined).
    queue,
    dispatch: normalizeDispatch(r.dispatch),
    frameAge: allNumbers<FrameAgeStat>(r.frameAge, ["count", "lastMs", "meanMs", "maxMs"]),
  };
}

/** Coerce a raw probe `queue` field to `QueueStat`, or `undefined` when absent
 *  or malformed (any of the three fields missing/non-numeric). Never throws. */
function normalizeQueue(q: unknown): QueueStat | undefined {
  if (!q || typeof q !== "object") return undefined;
  const { depth, highWater, capacity } = q as Record<string, unknown>;
  if (
    typeof depth === "number" &&
    typeof highWater === "number" &&
    typeof capacity === "number"
  )
    return { depth, highWater, capacity };
  return undefined;
}

/** `value` when each of `keys` is a number in it. */
function allNumbers<T extends object>(value: unknown, keys: (keyof T)[]): T | undefined {
  if (!value || typeof value !== "object") return undefined;
  return keys.every((key) => typeof (value as T)[key] === "number") ? (value as T) : undefined;
}

function normalizeDispatch(value: unknown): DispatchStat | undefined {
  const dispatch = allNumbers<DispatchStat>(value, ["frames", "totalMs", "waitMs"]);
  const complete = dispatch && ([dispatch.tap, dispatch.ring, dispatch.record])
    .every((copy) => allNumbers<CopyStat>(copy, ["count", "bytes", "ms"]));
  return complete ? dispatch : undefined;
}

/** The meters of one graph report and of every registered native probe batch —
 *  spliced into `perfSnapshot.workloads`. A throwing probe is skipped, never
 *  breaking the snapshot. */
export function nativeProbes(rows: readonly Row[] = []): Record<string, WorkloadSnapshot> {
  const out: Record<string, WorkloadSnapshot> = {};
  for (const { id, stats } of rows)
    if (stats) out[id] = stats as WorkloadSnapshot;
  for (const source of sources) {
    try {
      for (const [name, row] of Object.entries(source()))
        out[name] = normalizeProbeRow(row);
    } catch {
      // a native probe must never break the perf snapshot
    }
  }
  return out;
}
