// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import { compareMotion } from "@modules/multi-fovea/planner/dynamics/comparison";
import { cubicMap, cycleFromVisits, voltageMaps } from "@modules/multi-fovea/planner/dynamics/periodic";
import { ShadowMonitor } from "@modules/multi-fovea/planner/dynamics/shadow";
import type { PlannedVisit } from "@modules/multi-fovea/planner/loop";
import { recordedPeriodicInput } from "./helpers/periodic-motion";

const delay = 5350;
function pass(n: number) {
  const input = recordedPeriodicInput();
  const boundaries = [0, 16000, 33000, 50000];
  return input.windows.map((w, i) => {
    const start = boundaries[i], end = boundaries[i+1];
    const samples = input.samples.filter(p => p.tOffsetUs >= start && p.tOffsetUs < end)
      .map(p => ({ ...p, tOffsetUs: p.tOffsetUs - start }));
    const angles = input.samples.find(p => p.tOffsetUs === end)?.angles ?? input.samples[0].angles;
    samples.push({ tOffsetUs: end - start, angles });
    samples.push({ tOffsetUs: end - start + 1000, angles: input.samples[20].angles });
    return {
      pass: n, target: { id: String(i), location: { kind: "fixed" }, revision: 2, generation: 1 },
      schedule: { directHandoff: true, startUs: n * input.periodUs + start, triggerDelayUs: delay,
        markers: [{ ...w, tOffsetUs: w.tOffsetUs - start + delay }] },
      motion: { handoff: { tOffsetUs: end - start }, samples },
    } as unknown as PlannedVisit;
  });
}

it("recognizes deserialized repeats, cuts off unused tails and applies the trigger delay only once", () => {
  const first = pass(1), next = pass(2)[0];
  const cycle = cycleFromVisits(first, next)!;
  expect(cycle.windows).toEqual(recordedPeriodicInput().windows);
  expect(cycle.samples.at(-1)).toEqual({ ...cycle.samples[0], tOffsetUs: 50000 });
  next.schedule.startUs++;
  expect(cycleFromVisits(first, next)).toBeUndefined();
});

it("compares both eyes on identical exposed samples of the recorded loop", () => {
  const result = compareMotion(recordedPeriodicInput(), delay);
  for (const { baseline, candidate } of Object.values(result.nominal)) {
    expect(baseline!.rmsRad * 1000).toBeCloseTo(1.809, 2);
    expect(candidate!.rmsRad * 1000).toBeLessThan(.065);
  }
  expect(result.preview[0]).toEqual(result.preview.at(-1));
});

it("solves a repeat once and discards an outstanding comparison on a missed pass", async () => {
  const input = recordedPeriodicInput();
  const pending = Promise.withResolvers<ReturnType<typeof compareMotion>>();
  const solve = vi.fn(() => pending.promise);
  const publish = vi.fn();
  const monitor = new ShadowMonitor({ eyes: input.models, limits: {
    maxSlewVoltsPerMs: 8, voltageLimit: 170, maxTimingErrorUs: 100,
  }, expiresAtMs: Date.now() + 60000 } as never, input as never, () => ({} as never), publish, solve);
  for (const v of [...pass(1), ...pass(2)]) monitor.start(v);
  expect(solve).not.toHaveBeenCalled();
  for (const v of [...pass(3), ...pass(4)]) monitor.start(v);
  expect(solve).toHaveBeenCalledOnce();
  monitor.reset(4);
  pending.resolve(compareMotion(input, delay));
  await pending.promise;
  expect(publish.mock.calls).toEqual([[]]);
});

it("replays native cubic terms, including the mixed terms and per-eye drift", () => {
  const A2V = { features: ["x", "y"],
    expansions: ["x^{3}", "x^{2} * y", "x * y^{2}", "y^{3}", "x^{2}", "x * y", "y^{2}", "x", "y", ""],
    parameters: { x: [1,2,3,4,5,6,7,8,9,10], y: [0,0,0,0,0,0,0,1,2,3] } };
  const maps = voltageMaps({ LE: { A2V }, RE: { A2V }, config: { drift_l: { x: 1, y: 1 } } } as never);
  expect(cubicMap(maps.L)({ x: 3, y: 4 })).toEqual({ x: 8+24+54+108+20+36+63+16+27+10, y: 11 });
  expect(cubicMap(maps.R)({ x: 3, y: 4 }).y).toBe(14);
});
