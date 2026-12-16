// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { describe, expect, it } from "vitest";
import { demoRig, demoTargets, runSimulation } from "@modules/multi-fovea/planner/simulation";
import { replayJsonl, simulateReplay, type ReplayArrival } from "@modules/multi-fovea/planner/replay";

const turns = runSimulation(demoRig(), demoTargets(), 1);
const stereo = turns.slice(0, 1);
const left = { runId: "demo", eye: "L", serial: "sim-L", epoch: 1 } as const;
const frame = { ...left, kind: "frame", atUs: 6_010, counter: 1 } as const;
const outcome = { ...left, kind: "outcome", visit: 1, marker: 0, riseUs: 6_000, fallUs: 8_000 } as const;

function replay(arrivals: ReplayArrival[]) {
  const events = simulateReplay(stereo, { arrivals });
  return {
    unmatched: events.filter(e => e.kind === "arrival" && e.unmatched),
    left: events.find(e => e.kind === "association" && e.eye === "L"),
    pair: events.find(e => e.kind === "stereo"),
  };
}

describe("simulation replay", () => {
  it("exports deterministic JSONL evidence for the mixed pass, preserving skips and both mono visits", () => {
    const attempts = [...turns, { kind: "skipped", pass: 2, visit: 4, targetId: "A", reason: "No current track" } as const];
    const events = simulateReplay(attempts, { runId: "fixture" });
    const lines = replayJsonl(events).trim().split("\n").map(line => JSON.parse(line));
    expect(lines.every((x, i) => x.seq === i + 1 && x.runId === "fixture")).toBe(true);
    expect(lines[0]).toMatchObject({ kind: "simulation", synthetic: true, truncated: false });
    expect(lines[1].motion.samples.length).toBeGreaterThan(2);
    expect(lines[1].estimate.frameId).toBe("wide:0");
    expect(lines[4]).toMatchObject(attempts[3]);
    expect(events.filter(e => e.kind === "association")).toMatchObject([
      { visit: 1, eye: "L", method: "counter" }, { visit: 1, eye: "R", method: "counter" },
      { visit: 2, eye: "L", method: "counter", frame: { atUs: 22_000 },
        outcome: { riseUs: 22_000, fallUs: 42_000 } },
      { visit: 3, eye: "R", method: "counter", frame: { atUs: 60_000 },
        outcome: { riseUs: 60_000, fallUs: 80_000 } },
    ]);
    expect(events.filter(e => e.kind === "stereo")).toMatchObject([{ visit: 1, marker: 0, paired: true }]);
    expect(replayJsonl(simulateReplay(attempts, { runId: "fixture" }))).toBe(replayJsonl(events));
  });

  it("preserves per-eye frame identities when a 128-visit export evicts a stereo and a left-only visit", () => {
    const runId = "continuous";
    const history = runSimulation(demoRig(), demoTargets(), 44).slice(0, 130);
    const full = simulateReplay(history, { runId });
    const counterStart = { L: 2, R: 1 };
    const recent = simulateReplay(history.slice(-128), { runId, counterStart, truncated: true });
    expect(recent[0]).toMatchObject({ runId, truncated: true, counterStart: { L: 2, R: 1 } });
    const arrivals = (events: typeof full) => events.filter(e => e.kind === "arrival").map(e => e.data);
    expect(arrivals(recent)).toEqual(arrivals(full).slice(6));
  });

  it("matches a unique calibrated frame independently of arrival order and retains a missing partner", () => {
    const a = replay([frame, outcome]);
    const b = replay([outcome, frame]);
    expect(a).toEqual(b);
    expect(a.left).toMatchObject({ method: "timestamp", residualUs: 10, frame });
    expect(a.pair).toMatchObject({ paired: false, reason: "missing partner" });
  });

  it("never falls back to timestamps for a conflicting counter or borrows another camera's evidence", () => {
    const result = replay([
      { ...outcome, counter: 2 }, frame,
      { ...frame, counter: 2, epoch: 0 },
      { ...frame, counter: 2, serial: "sim-R" },
      { ...frame, counter: 2, runId: "previous" },
    ]);
    expect(result.left).toMatchObject({ reason: "no matching frame", frame: null });
    expect(result.unmatched).toHaveLength(5);
  });

  it("leaves duplicated evidence and competing timestamp matches ambiguous", () => {
    expect(replay([frame, outcome, outcome]).left).toMatchObject({ reason: "duplicate outcome" });
    expect(replay([frame, frame, outcome]).left).toMatchObject({ reason: "ambiguous frame" });
    expect(replay([frame, { ...frame, counter: 2, atUs: 6_030 }, outcome]).left)
      .toMatchObject({ reason: "ambiguous frame" });
    expect(replay([{ ...frame, calibrated: false }, outcome]).left).toMatchObject({ frame: null });
  });

  it("does not pair exposures with skewed trailing edges even when both individual frames match", () => {
    const right = { eye: "R", serial: "sim-R" } as const;
    const result = replay([frame, outcome, { ...frame, ...right }, { ...outcome, ...right, fallUs: 8_150 }]);
    expect(result.unmatched).toHaveLength(0);
    expect(result.pair).toMatchObject({ paired: false, reason: "strobe skew", skewUs: 150 });
  });
});
