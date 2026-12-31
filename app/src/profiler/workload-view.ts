// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// PURE snapshot→view-model transform for the profiler's workload sections
// (Vue-free, unit-tested): interval utilization/rates by diffing the current +
// previous `perfSnapshot.workloads`, falling back to cumulative when there is
// nothing to diff. Time comes from each snapshot's `snapshotAt`, never Date.now.
// spec: docs/spec/orchestration/profiler-graph.md#workloads

import type { WorkloadCounterSnapshot } from "@lib/orchestrator/contracts";
import { ROLE, type Role } from "@lib/camera-config";
import type { GraphNode } from "@lib/orchestrator/graph-contract";
import { SATURATED_UTILIZATION, type DispatchStat, type FrameAgeStat, type WorkloadSnapshot } from "@lib/orchestrator/stats";

export type WorkloadCounterRow = {
  name: string;
  /** Cumulative count since the meter registered. */
  count: number;
  /** Interval rate when a comparable previous snapshot exists, else the
   *  meter's cumulative rate. */
  ratePerSec: number;
  /** Stall diagnostic: largest inter-arrival interval (ms) over the trailing
   *  10 s. Flat ≈ period → this producer stream is healthy; a spike is a stall. */
  maxIntervalMs: number;
  /** True when `maxIntervalMs` exceeds `STALL_FACTOR` × the stream's nominal
   *  period (from its cumulative rate) — the "obvious bad value" highlight. */
  stalled: boolean;
};

/** A stream whose worst 10 s gap exceeds this multiple of its nominal period is
 *  flagged stalled. ~2× (a periodic tens-of-ms freeze on a
 *  ~18 ms/55 fps producer trips it). Exported for the unit test to pin. */
export const STALL_FACTOR = 2;

export type WorkloadDropRow = { reason: string; count: number };

/** Per frame handed out, over the same interval as the row's rates. */
export type WorkloadDispatchRow = {
  ms: number;
  waitMs: number;
  /** In-process consumers that share the tap copy. */
  taps: number;
  copies: { to: "tap" | "ring" | "record"; count: number; bytes: number; ms: number }[];
};

export type WorkloadRow = {
  name: string;
  /** Share of its thread's time taken [0, 1], `busy` plus `dispatching`; interval-based when diffable, else cumulative. */
  utilization: number;
  /** Its own work. */
  busy: number;
  /** Handing frames to its consumers: copies, and waiting on a full queue. */
  dispatching: number;
  /** No consumer asks for frames, so it rightly makes none. */
  parked: boolean;
  starved: boolean;
  /** What the node says is wrong with it. */
  note: string | null;
  /** A stream paused for over `STALL_FACTOR` of its period though frames are wanted. */
  stalled: boolean;
  /** The worst gap of any of its streams. */
  maxIntervalMs: number | null;
  /** True when `utilization` (and the rates) came from an interval diff,
   *  false when they're cumulative-since-registration fallbacks. */
  interval: boolean;
  /** Cumulative busy milliseconds and wall-clock uptime, for the sub-label. */
  busyMs: number;
  uptimeMs: number;
  inputs: WorkloadCounterRow[];
  outputs: WorkloadCounterRow[];
  drops: {
    total: number;
    ratePerSec: number;
    /** Sorted by count descending, then reason — worst offender first. */
    byReason: WorkloadDropRow[];
  };
  /** Null when the workload handed no frame out over the interval. */
  dispatch: WorkloadDispatchRow | null;
  /** Newest frame's age at the ring write and the worst of the trailing 10 s;
   *  null when no frame arrived over the interval. */
  frameAge: { lastMs: number; maxMs: number } | null;
};

/** Utilization thresholds for the meter's status tint. The numeric % is
 *  always printed next to the bar, so the tint is redundant encoding, never
 *  color-alone. Exported for the unit test to pin. */
export const UTILIZATION_WARN = 0.75;
export const UTILIZATION_HIGH = SATURATED_UTILIZATION;

export type UtilizationLevel = "ok" | "warn" | "high";

export function utilizationLevel(utilization: number): UtilizationLevel {
  if (utilization >= UTILIZATION_HIGH) return "high";
  if (utilization >= UTILIZATION_WARN) return "warn";
  return "ok";
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** A previous snapshot is only diffable against the current one if it is the
 *  same registration (same `startedAt` — a dispose/re-register cycle resets
 *  the counters, so diffing across it would go negative) and time actually
 *  advanced between the two. */
function diffable(cur: WorkloadSnapshot, prev: WorkloadSnapshot | undefined): prev is WorkloadSnapshot {
  return (
    prev !== undefined &&
    prev.window.startedAt === cur.window.startedAt &&
    cur.window.snapshotAt > prev.window.snapshotAt
  );
}

function counterRows(
  cur: Record<string, WorkloadCounterSnapshot>,
  prev: Record<string, WorkloadCounterSnapshot> | null,
  dtSec: number | null,
  parked: boolean,
): WorkloadCounterRow[] {
  return Object.keys(cur)
    .sort()
    .map((name) => {
      const c = cur[name];
      const p = prev?.[name];
      // A name that first appears mid-flight (undeclared inputs are tracked
      // lazily) has no previous count — its whole count landed "recently,"
      // so diffing against an implicit 0 is the honest interval reading.
      const ratePerSec =
        dtSec !== null ? Math.max(0, (c.count - (p?.count ?? 0)) / dtSec) : c.ratePerSec;
      const maxIntervalMs = c.maxIntervalMs ?? 0;
      // Nominal period from the stable CUMULATIVE rate (not the momentary diff,
      // which the stall itself would deflate and hide the highlight).
      const nominalPeriodMs = c.ratePerSec > 0 ? 1000 / c.ratePerSec : Infinity;
      const stalled = !parked && maxIntervalMs > STALL_FACTOR * nominalPeriodMs;
      return { name, count: c.count, ratePerSec, maxIntervalMs, stalled };
    });
}

function dispatchRow(cur: DispatchStat | undefined, prev: DispatchStat | undefined): WorkloadDispatchRow | null {
  if (!cur) return null;
  const frames = cur.frames - (prev?.frames ?? 0);
  if (frames <= 0) return null;
  const copies = (["tap", "ring", "record"] as const)
    .map((to) => ({
      to,
      count: (cur[to].count - (prev?.[to].count ?? 0)) / frames,
      bytes: (cur[to].bytes - (prev?.[to].bytes ?? 0)) / frames,
      ms: (cur[to].ms - (prev?.[to].ms ?? 0)) / frames,
    }))
    .filter((copy) => copy.count > 0);
  return {
    ms: (cur.totalMs - (prev?.totalMs ?? 0)) / frames,
    waitMs: (cur.waitMs - (prev?.waitMs ?? 0)) / frames,
    taps: (cur.taps - (prev?.taps ?? 0)) / frames,
    copies,
  };
}

function ageRow(cur: FrameAgeStat | undefined, prev: FrameAgeStat | undefined): WorkloadRow["frameAge"] {
  if (!cur || cur.count <= (prev?.count ?? 0)) return null;
  return { lastMs: cur.lastMs, maxMs: Math.max(cur.maxMs, cur.lastMs) };
}

export type NodeState = Pick<GraphNode, "state" | "error">;

/**
 * The transform. `cur`/`prev` are `perfSnapshot.workloads` from the current
 * and previous poll ticks (`prev` null on the first tick). Workloads present
 * only in `prev` (disposed since) simply drop out; workloads present only in
 * `cur` (fresh) get cumulative fallbacks until the next tick can diff them.
 * Rows sort by name so the section order is stable across polls.
 */
export function workloadRows(
  cur: Record<string, WorkloadSnapshot>,
  prev: Record<string, WorkloadSnapshot> | null,
  /** What the graph says of its nodes. */
  nodes: ReadonlyMap<string, NodeState> = new Map(),
): WorkloadRow[] {
  return Object.keys(cur)
    .sort()
    .map((name) => {
      const c = cur[name];
      const p = prev?.[name];
      const canDiff = diffable(c, p);
      const dtMs = canDiff ? c.window.snapshotAt - p.window.snapshotAt : null;
      const dtSec = dtMs !== null ? dtMs / 1000 : null;

      const { state, error = null } = nodes.get(name) ?? {}, parked = state === "parked";
      const busy = clamp01(dtMs !== null ? (c.busyMs - p!.busyMs) / dtMs : c.utilization);
      const handing = (w: WorkloadSnapshot) => w.dispatch?.totalMs ?? 0;
      const dispatching = clamp01(dtMs !== null ? (handing(c) - handing(p!)) / dtMs : handing(c) / c.window.uptimeMs);
      const inputs = counterRows(c.inputs, canDiff ? p.inputs : null, dtSec, parked);
      const outputs = counterRows(c.outputs, canDiff ? p.outputs : null, dtSec, parked);
      const streams = [...inputs, ...outputs];

      const dropTotal = c.drops.total;
      const dropRate =
        dtSec !== null
          ? Math.max(0, (dropTotal - p!.drops.total) / dtSec)
          : c.drops.ratePerSec;
      const byReason = Object.entries(c.drops.byReason)
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

      return {
        name,
        utilization: clamp01(busy + dispatching),
        busy,
        dispatching,
        parked,
        starved: state === "starved",
        note: error,
        stalled: streams.some((stream) => stream.stalled),
        maxIntervalMs: streams.length ? Math.max(...streams.map((stream) => stream.maxIntervalMs)) : null,
        interval: dtMs !== null,
        busyMs: c.busyMs,
        uptimeMs: c.window.uptimeMs,
        inputs,
        outputs,
        drops: { total: dropTotal, ratePerSec: dropRate, byReason },
        dispatch: dispatchRow(c.dispatch, canDiff ? p.dispatch : undefined),
        frameAge: ageRow(c.frameAge, canDiff ? p.frameAge : undefined),
      };
    });
}

// ---- the table ---------------------------------------------------------------

/** One quiet stream of a node that delivers on another is a gap, not a stall. */
const silent = (row: WorkloadRow) => row.stalled && [...row.inputs, ...row.outputs].every((s) => s.ratePerSec === 0);
export const stateOf = (row: WorkloadRow): "saturated" | "starved" | "stalled" | "parked" | "running" =>
  row.utilization >= UTILIZATION_HIGH ? "saturated" : row.parked ? "parked" : row.starved ? "starved" : silent(row) ? "stalled" : "running";

const sum = (row: WorkloadRow, what: "count" | "bytes") => row.dispatch?.copies.reduce((total, copy) => total + copy[what], 0) ?? -1;
const fastest = (streams: readonly WorkloadCounterRow[]) => Math.max(-1, ...streams.map((s) => s.ratePerSec));
const STATES = ["running", "parked", "stalled", "starved", "saturated"];

/** Heading, title and what a click sorts by. */
export const WORKLOAD_COLUMNS = [
  { id: "name", label: "producer", title: "The graph node, which also names its thread", key: (w: WorkloadRow) => w.name },
  { id: "state", label: "state", title: "parked: nobody asks for frames\nstarved: nothing comes in\nstalled: asked for, but no stream moved since the last sample\nsaturated: busy and dispatch take 90 %", key: (w: WorkloadRow) => STATES.indexOf(stateOf(w)) },
  { id: "in", label: "in Hz", title: "Fastest input", key: (w: WorkloadRow) => fastest(w.inputs) },
  { id: "out", label: "out Hz", title: "Fastest output", key: (w: WorkloadRow) => fastest(w.outputs) },
  { id: "gap", label: "gap ms", title: "Longest wait between two frames in the last 10 s · amber: over twice the period", key: (w: WorkloadRow) => w.maxIntervalMs ?? -1 },
  { id: "load", label: "load", title: "Share of the thread's time taken: busy, then dispatch", key: (w: WorkloadRow) => w.utilization },
  { id: "busy", label: "busy %", title: "Its own work, without handing frames out", key: (w: WorkloadRow) => w.busy },
  { id: "dispatch", label: "disp %", title: "Handing frames to its consumers: copies, and waiting on a full queue", key: (w: WorkloadRow) => w.dispatching },
  { id: "copies", label: "copies", title: "Copies made of each frame", key: (w: WorkloadRow) => sum(w, "count") },
  { id: "megabytes", label: "MB", title: "Megabytes copied for each frame, all copies together", key: (w: WorkloadRow) => sum(w, "bytes") },
  { id: "age", label: "age ms", title: "From the sensor's stamp to the pipe taking the newest frame", key: (w: WorkloadRow) => w.frameAge?.lastMs ?? -Infinity },
  { id: "drops", label: "drops", title: "Frames dropped each second", key: (w: WorkloadRow) => w.drops.ratePerSec },
] as const;
export type WorkloadColumn = (typeof WORKLOAD_COLUMNS)[number]["id"];

export function sortedNames(rows: readonly WorkloadRow[], by: WorkloadColumn, down: boolean): string[] {
  const { key } = WORKLOAD_COLUMNS.find((column) => column.id === by)!;
  const compare = (a: WorkloadRow, b: WorkloadRow) => {
    const x = key(a), y = key(b);
    return (x < y ? -1 : x > y ? 1 : 0) * (down ? -1 : 1) || a.name.localeCompare(b.name);
  };
  return [...rows].sort(compare).map(({ name }) => name);
}

/** The rows as `order` names them; ones it does not know follow by name. */
export function inOrder(rows: readonly WorkloadRow[], order: readonly string[]): WorkloadRow[] {
  const at = new Map(order.map((name, i) => [name, i]));
  return [...rows].sort((a, b) => (at.get(a.name) ?? Infinity) - (at.get(b.name) ?? Infinity) || a.name.localeCompare(b.name));
}

export const streamsTitle = (streams: readonly WorkloadCounterRow[]): string =>
  streams.map((s) => `${s.name}: ${s.ratePerSec.toFixed(1)} Hz · ${s.count.toLocaleString()} in all · longest gap ${s.maxIntervalMs.toFixed(1)} ms`).join("\n") || "None";

/** A node's path with its camera by name, where its role is known. */
export const nodeName = (name: string, roles: Record<string, string> = {}): string =>
  name.replace(/^camera\/([^/]+)/, (path, serial: string) => ROLE[roles[serial] as Role] ?? path);

/** The camera and the end of a node's path, which tell producers apart; `tail` is never clipped. */
export function shortName(name: string, roles?: Record<string, string>): { head: string; tail: string } {
  const path = nodeName(name, roles).replace(/^camera\//, "").split("/");
  const short = path.length > 3 ? [path[0]!, "…", ...path.slice(-2)] : path;
  const tail = short.pop()!;
  return { head: short.map((part) => `${part}/`).join(""), tail };
}

const NO_FRAMES = "No frame handed out since the last sample";
const whyNoFrames = (row: WorkloadRow) => (row.parked ? "Parked: no consumer asks for frames" : NO_FRAMES);
export const dispatchTitle = (row: WorkloadRow): string => !row.dispatch ? whyNoFrames(row) : [
  `${row.dispatch.ms.toFixed(2)} ms for each frame, to ${row.dispatch.taps.toFixed(1)} consumers in this process`,
  ...(row.dispatch.waitMs > 0 ? [`${row.dispatch.waitMs.toFixed(2)} ms of it waiting on a full queue`] : []),
].join("\n");

const COPY = { tap: "shared by the consumers in this process", ring: "to the ring other processes read", record: "for the recorder" };
export const copiesTitle = (row: WorkloadRow): string => !row.dispatch ? whyNoFrames(row)
  : row.dispatch.copies.map((c) => `${c.count.toFixed(1)} copies per frame ${COPY[c.to]}: ${(c.bytes / 1e6).toFixed(1)} MB, ${c.ms.toFixed(2)} ms`).join("\n") || "Copied nowhere";

export const ageTitle = (row: WorkloadRow): string => row.frameAge ? `Longest in 10 s: ${row.frameAge.maxMs.toFixed(1)} ms`
  : !row.dispatch ? whyNoFrames(row)
  : "No frame stamped on the host's clock went through a pipe";
