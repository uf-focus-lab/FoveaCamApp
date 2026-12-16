// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import type { VisitTurn } from "./loop";

type Eye = "L" | "R";
type Camera = { serial: string; epoch: number };
type Marker = { visit: number; marker: number; eye: Eye };
type Expected = Marker & { kind: "expected"; triggerUs: number; pulseUs: number };
type Source = Camera & { runId: string; eye: Eye };
type Outcome = Source & Marker & {
  kind: "outcome";
  riseUs: number;
  fallUs: number;
  /** Present only for a verified common trigger counter. */
  counter?: number;
};
type Frame = Source & {
  kind: "frame";
  counter: number;
  atUs: number;
  calibrated?: boolean;
};
export type ReplayArrival = Frame | Outcome;
export type ReplayOptions = {
  runId?: string;
  counterStart?: Record<Eye, number>;
  truncated?: boolean;
  cameras?: Record<Eye, Camera>;
  arrivals?: readonly ReplayArrival[];
  toleranceUs?: number;
  maxSkewUs?: number;
};

type Association = Marker & {
  kind: "association";
  frame: Frame | null;
  outcome: Outcome | null;
  residualUs: number | null;
  method: "counter" | "timestamp" | null;
  reason: string | null;
};
type RecordBody = VisitTurn | Expected | Association
  | { kind: "simulation"; version: 1; synthetic: boolean; cameras: Record<Eye, Camera>; toleranceUs: number;
      maxSkewUs: number; counterStart: Record<Eye, number>; truncated: boolean }
  | { kind: "arrival"; data: ReplayArrival; unmatched: boolean }
  | { kind: "stereo"; visit: number; marker: number; paired: boolean; skewUs: number | null; reason: string | null };
export type ReplayEvent = RecordBody & { runId: string; seq: number };

function syntheticArrivals(expected: Expected[], runId: string, cameras: Record<Eye, Camera>, counterStart: Record<Eye, number>) {
  const count = { ...counterStart };
  const arrivals: ReplayArrival[] = [];
  for (const { visit, marker, eye, triggerUs, pulseUs } of expected) {
    const source = { runId, eye, ...cameras[eye], counter: ++count[eye] };
    const frame: Frame = { kind: "frame", ...source, atUs: triggerUs };
    const outcome: Outcome = { kind: "outcome", ...source, visit, marker, riseUs: triggerUs, fallUs: triggerUs + pulseUs };
    if (source.counter % 2) arrivals.push(frame, outcome);
    else arrivals.push(outcome, frame);
  }
  return arrivals;
}

function groupBy<T>(items: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const value of items) {
    const k = key(value);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(value);
  }
  return groups;
}

const markerKey = (m: Marker) => [m.visit, m.marker, m.eye].join("/");
const counterKey = (f: Frame | Outcome) => [f.eye, f.counter].join("/");
const stampKey = (f: Frame) => [f.eye, f.atUs].join("/");

export function simulateReplay(turns: readonly VisitTurn[], options: ReplayOptions = {}): ReplayEvent[] {
  const {
    runId = "demo", toleranceUs = 100, maxSkewUs = 100,
    counterStart = { L: 0, R: 0 }, truncated = false,
    cameras = { L: { serial: "sim-L", epoch: 1 }, R: { serial: "sim-R", epoch: 1 } },
  } = options;
  if (new Set(turns.map(t => t.visit)).size !== turns.length) throw new Error("Duplicate visit number within run");
  const expected: Expected[] = [];
  for (const turn of turns) {
    if (turn.kind !== "planned") continue;
    for (const [marker, pulse] of turn.schedule.markers.entries()) {
      for (const eye of pulse.cameras) {
        expected.push({ kind: "expected", visit: turn.visit, marker, eye,
          triggerUs: turn.schedule.startUs + pulse.tOffsetUs, pulseUs: pulse.pulseUs });
      }
    }
  }

  const arrivals = options.arrivals ?? syntheticArrivals(expected, runId, cameras, counterStart);
  const scoped = arrivals.filter(a => a.runId === runId && a.serial === cameras[a.eye].serial && a.epoch === cameras[a.eye].epoch);
  const frames = scoped.filter(f => f.kind === "frame");
  const outcomes = scoped.filter(o => o.kind === "outcome");
  const byCounter = groupBy(frames, counterKey);
  const byStamp = groupBy(frames, stampKey);
  const byMarker = groupBy(outcomes, markerKey);
  const candidates = new Map<Outcome, Frame[]>();
  const claims = new Map<Frame, number>();
  for (const o of outcomes) {
    const matches = o.counter !== undefined
      ? byCounter.get(counterKey(o)) ?? []
      : frames.filter(f => f.eye === o.eye && f.calibrated !== false && Math.abs(f.atUs - o.riseUs) <= toleranceUs);
    candidates.set(o, matches);
    for (const f of matches) claims.set(f, (claims.get(f) ?? 0) + 1);
  }

  // A unique candidate must also be claimed by exactly one outcome, independent of arrival order.
  const used = new Set<ReplayArrival>();
  const associations = expected.map(({ visit, marker, eye }): Association => {
    const key = { visit, marker, eye };
    const records = byMarker.get(markerKey(key)) ?? [];
    const outcome = records.length === 1 ? records[0] : null;
    const missing = (reason: string): Association => ({
      kind: "association", ...key, outcome, frame: null, method: null, residualUs: null, reason,
    });
    if (!outcome) return missing(records.length ? "duplicate outcome" : "missing outcome");
    if (!(outcome.fallUs > outcome.riseUs)) return missing("invalid strobe");
    const matches = candidates.get(outcome)!;
    if (!matches.length) return missing("no matching frame");
    const frame = matches[0];
    if (matches.length !== 1 || claims.get(frame) !== 1 ||
        byCounter.get(counterKey(frame))!.length !== 1 || byStamp.get(stampKey(frame))!.length !== 1)
      return missing("ambiguous frame");
    used.add(frame);
    used.add(outcome);
    return { kind: "association", ...key, outcome, frame, method: outcome.counter === undefined ? "timestamp" : "counter",
      residualUs: frame.calibrated === false ? null : frame.atUs - outcome.riseUs, reason: null };
  });

  const events: ReplayEvent[] = [];
  function append(body: RecordBody) {
    events.push({ ...body, runId, seq: events.length + 1 });
  }
  append({ kind: "simulation", version: 1, synthetic: !options.arrivals, cameras, toleranceUs, maxSkewUs,
    counterStart: { ...counterStart }, truncated });
  turns.forEach(append);
  expected.forEach(append);
  for (const data of arrivals) append({ kind: "arrival", data, unmatched: !used.has(data) });
  associations.forEach(append);
  for (const group of groupBy(associations, a => [a.visit, a.marker].join("/")).values()) {
    if (group.length !== 2) continue;
    const [l, r] = group;
    const skewUs = l.frame && r.frame && l.outcome && r.outcome ? Math.max(
      Math.abs(l.outcome.riseUs - r.outcome.riseUs), Math.abs(l.outcome.fallUs - r.outcome.fallUs),
    ) : null;
    const reason = skewUs === null ? "missing partner" : skewUs > maxSkewUs ? "strobe skew" : null;
    append({ kind: "stereo", visit: l.visit, marker: l.marker, paired: !reason, skewUs, reason });
  }
  return events;
}

export function replayJsonl(events: readonly ReplayEvent[]): string {
  return events.map(event => JSON.stringify(event)).join("\n") + "\n";
}
