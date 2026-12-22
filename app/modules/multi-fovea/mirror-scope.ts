// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";
import type { Pose } from "core/Motion";
import type { TargetExposure } from "./contract";
import type { Eye } from "@lib/eyes";
import { usToNs } from "@lib/util/time";

type Axis = "x" | "y";

export type ScopeWindow = {
  id: string;
  eye: Eye;
  /** µs from the scope's start. */
  openUs: number;
  closeUs: number;
  /** Reference volts at the window's middle. */
  intended: Point2d | null;
  ok: boolean;
  status: string;
};

/** Volts per sample, `stepUs` apart from the start; null where the lane had no plan. */
export type ScopeLane = { command: (Point2d | null)[]; mirror: (Point2d | null)[] };

/** The last tour loop of both lanes as planned, with the exposures flown in it. */
export type MirrorScope = {
  spanUs: number;
  stepUs: number;
  L: ScopeLane;
  R: ScopeLane;
  windows: ScopeWindow[];
};

export const SCOPE_SAMPLES = 240;
const MAX_SPAN_NS = 2_000_000_000n;
const TAIL = 0.04;

function eyeOf(exposure: TargetExposure, eye: Eye) {
  return eye === "L" ? exposure.record.left : exposure.record.right;
}

function edges(exposure: TargetExposure, eye: Eye): [bigint, bigint] | null {
  const e = eyeOf(exposure, eye);
  const open = e?.riseNs ?? exposure.record.triggerNs;
  const close = e?.fallNs ?? exposure.record.releaseNs;
  return e && open !== null && close !== null && close >= open ? [BigInt(open), BigInt(close)] : null;
}

/** Longest interval between a target's two newest exposures: one tour loop. */
function loopNs(opens: Map<string, bigint[]>): bigint | null {
  let loop: bigint | null = null;
  for (const times of opens.values()) {
    if (times.length < 2) continue;
    const sorted = [...times].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const gap = sorted.at(-1)! - sorted.at(-2)!;
    if (loop === null || gap > loop) loop = gap;
  }
  return loop;
}

/** Samples the planned path over the newest loop of `exposures`. */
export function buildScope(exposures: readonly TargetExposure[], poseAt: (hostNs: bigint) => Pose | null,
  samples = SCOPE_SAMPLES): MirrorScope | null {
  const flown: { exposure: TargetExposure; eye: Eye; open: bigint; close: bigint }[] = [];
  const opens = new Map<string, bigint[]>();
  for (const exposure of exposures) {
    let first: bigint | null = null;
    for (const eye of exposure.eyes) {
      const at = edges(exposure, eye);
      if (!at) continue;
      flown.push({ exposure, eye, open: at[0], close: at[1] });
      if (first === null || at[0] < first) first = at[0];
    }
    if (first !== null) opens.set(exposure.id, [...opens.get(exposure.id) ?? [], first]);
  }
  if (!flown.length) return null;
  const last = flown.reduce((max, f) => (f.close > max ? f.close : max), flown[0].close);
  const earliest = flown.reduce((min, f) => (f.open < min ? f.open : min), flown[0].open);
  let loop = loopNs(opens) ?? last - earliest;
  if (loop <= 0n) loop = last - flown[0].open + 1n;
  const body = loop > MAX_SPAN_NS ? MAX_SPAN_NS : loop;
  const span = body + body * BigInt(Math.round(TAIL * 1000)) / 1000n;
  const end = last + (span - body) / 2n;
  const start = end - span;
  const spanUs = Number(span) / 1000;
  const stepUs = spanUs / (samples - 1);
  const lanes: Record<Eye, ScopeLane> = { L: { command: [], mirror: [] }, R: { command: [], mirror: [] } };
  for (let i = 0; i < samples; i++) {
    const pose = poseAt(start + usToNs(i * stepUs));
    for (const [eye, p] of [["L", pose?.left], ["R", pose?.right]] as const) {
      lanes[eye].command.push(p ? { x: p.volts.x, y: p.volts.y } : null);
      lanes[eye].mirror.push(p?.mirror ? { x: p.mirror.volts.x, y: p.mirror.volts.y } : null);
    }
  }
  const windows = flown.filter(f => f.close > start).map(({ exposure, eye, open, close }): ScopeWindow => {
    const intended = eyeOf(exposure, eye)?.intended?.volts;
    return {
      id: exposure.id, eye,
      openUs: Number(open - start) / 1000, closeUs: Number(close - start) / 1000,
      intended: intended ? { x: intended.x, y: intended.y } : null,
      ok: exposure.record.status === "Ok",
      status: exposure.record.status,
    };
  });
  return { spanUs, stepUs, ...lanes, windows };
}

const LIMITS = [0.5, 1, 2, 5, 10, 20, 25, 50, 75, 100, 150, 200];

/** Smallest round full scale, volts, holding every sample and reference. */
export function scopeLimit(scope: MirrorScope | null): number {
  if (!scope) return 1;
  let peak = 0;
  const see = (p: Point2d | null) => { if (p) peak = Math.max(peak, Math.abs(p.x), Math.abs(p.y)); };
  for (const eye of ["L", "R"] as const) {
    scope[eye].command.forEach(see);
    scope[eye].mirror.forEach(see);
  }
  scope.windows.forEach(w => see(w.intended));
  return LIMITS.find(v => peak <= v * 0.94) ?? LIMITS.at(-1)!;
}

export type Box = { x: number; y: number; width: number; height: number };

/** One trace as an SVG path, split where the lane had no plan. */
function path(points: (Point2d | null)[], to: (i: number, p: Point2d) => [number, number]) {
  let d = "", pen = false;
  points.forEach((p, i) => {
    if (!p) { pen = false; return; }
    const [x, y] = to(i, p);
    d += (pen ? "L" : "M") + x.toFixed(2) + " " + y.toFixed(2);
    pen = true;
  });
  return d;
}

/** One eye of the scope drawn in `box`: X and Y against time, full scale ±`limit`. */
export function timeTraces(scope: MirrorScope, eye: Eye, limit: number, box: Box, focus?: string) {
  const tx = (us: number) => box.x + box.width * us / scope.spanUs;
  const vy = (v: number) => box.y + box.height / 2 - box.height / 2 * Math.max(-1, Math.min(1, v / limit));
  const trace = (points: (Point2d | null)[], axis: Axis) =>
    path(points, (i, p) => [tx(i * scope.stepUs), vy(p[axis])]);
  const lane = scope[eye];
  return {
    command: { x: trace(lane.command, "x"), y: trace(lane.command, "y") },
    mirror: { x: trace(lane.mirror, "x"), y: trace(lane.mirror, "y") },
    windows: scope.windows.filter(w => w.eye === eye && w.closeUs > 0).map(w => {
      const x0 = tx(Math.max(0, w.openUs)), x1 = tx(Math.min(scope.spanUs, w.closeUs));
      return {
        id: w.id, ok: w.ok, status: w.status, focus: w.id === focus, openUs: w.openUs, closeUs: w.closeUs,
        volts: w.intended,
        x: x0, width: Math.max(0.5, x1 - x0),
        intended: w.intended && { x: vy(w.intended.x), y: vy(w.intended.y) },
      };
    }),
  };
}

/** One eye of the scope as XY paths in volts, for a pad of full scale ±`limit`. */
export function xyTraces(scope: MirrorScope, eye: Eye, focus?: string) {
  const lane = scope[eye];
  const at = (p: Point2d): [number, number] => [p.x, p.y];
  const exposed = (w: ScopeWindow) =>
    lane.mirror.slice(Math.max(0, Math.floor(w.openUs / scope.stepUs)), Math.ceil(w.closeUs / scope.stepUs) + 1);
  return {
    /** The newest modelled mirror position. */
    cursor: lane.mirror.findLast(p => p !== null) ?? null,
    command: path(lane.command, (_, p) => at(p)),
    mirror: path(lane.mirror, (_, p) => at(p)),
    windows: scope.windows.filter(w => w.eye === eye).map(w => ({
      id: w.id, ok: w.ok, focus: w.id === focus, intended: w.intended,
      exposed: path(exposed(w), (_, p) => at(p)),
    })),
  };
}
