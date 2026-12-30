// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The trigger self-test of one camera: what counts as a frame, and that free run always comes back.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pairBlockReason, testTriggerLegs, triggerFailures, type TriggerLegs } from "@modules/manage-cameras/trigger-test";
import { StrobeLinesError } from "@orchestrator/camera-trigger";
import { hostNowNs } from "@orchestrator/time-align";

/** The planner drops an exposure that opens sooner (`Options.leadUs`). */
const PLANNER_LEAD_NS = 3_000_000n;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A camera whose triggers work unless told otherwise. */
async function test(change: Partial<TriggerLegs> = {}, { sw = true, hw = true } = {}) {
  let count = 10;
  const log: string[] = [];
  const legs: TriggerLegs = {
    serial: "A", exposureUs: 8_000, frames: () => count,
    software: { enable: async () => void log.push("software"), fire: () => { count += sw ? 1 : 0; } },
    hardware: { enable: async () => void log.push("hardware"), fire: ({ pulseUs, atNs }, told) => {
      log.push(`pulse ${pulseUs}`);
      const late = atNs - hostNowNs() <= PLANNER_LEAD_NS;
      count += hw && !late ? 1 : 0;
      told(late ? { status: "Late", triggerNs: null } : { status: "Ok", triggerNs: atNs });
    } },
    freeRun: async () => void log.push("free run"),
    report: (text, level) => void log.push(`${level}: ${text}`),
    ...change,
  };
  const verdict = testTriggerLegs(legs);
  await vi.runAllTimersAsync();
  return { verdict: await verdict, log };
}

it("fires each leg once and runs free after each", async () => {
  expect(await test()).toEqual({ verdict: { sw: "ok", hw: "ok" }, log: ["software", "free run", "hardware", "pulse 8000", "free run"] });
  expect((await test({ exposureUs: 20 })).log).toContain("pulse 5000");
});

it("tells a dead software path from a dead line", async () => {
  expect((await test({}, { sw: false })).verdict).toEqual({ sw: "fail", hw: "ok" });
  expect((await test({}, { hw: false })).verdict).toEqual({ sw: "ok", hw: "fail" });
});

it("has no hardware verdict without the mirrors, and none at all while no frame can be counted", async () => {
  expect((await test({ hardware: null })).verdict).toEqual({ sw: "ok", hw: "no-controller" });
  const blind = await test({ frames: () => null });
  expect(blind.verdict).toEqual({ sw: "unavailable", hw: "unavailable" });
  expect(blind.log).toEqual(["software", "free run"]);
});

it("does not take a frame exposed before the trigger for the triggered one", async () => {
  const from = Date.now();
  const frames = () => Date.now() - from < 150 ? 10 : 11; // one still in readout
  expect((await test({ frames, hardware: null })).verdict.sw).toBe("fail");
});

it("waits for the frame of a long exposure", async () => {
  let due = Infinity;
  const late = (afterMs: number) => test({
    exposureUs: 900_000, frames: () => Date.now() >= due ? 1 : 0, hardware: null,
    software: { enable: async () => { due = Infinity; }, fire: () => { due = Date.now() + afterMs; } },
  });
  expect((await late(2_200)).verdict.sw).toBe("ok");
  expect((await late(2_400)).verdict.sw).toBe("fail");
});

it.each([
  ["dropped by the planner", { status: "Late", triggerNs: null }, "not-fired", ["warning: A hardware leg: no pulse (Late)"]],
  ["never heard of", null, "no-record", ["warning: A hardware leg: no record of the pulse"]],
  ["fired without a strobe", { status: "Timeout", triggerNs: 1n }, "fail", []],
] as const)("blames the wiring only for a pulse the controller fired: one %s", async (_what, record, hw, said) => {
  const { verdict, log } = await test({ hardware: { enable: async () => {}, fire: (_pulse, told) => { if (record) told(record); } } });
  expect([verdict, log.filter(line => line.startsWith("warning"))]).toEqual([{ sw: "ok", hw }, said]);
  expect(triggerFailures({ L: verdict, R: verdict }) !== null).toBe(hw === "fail");
});

it("a leg that throws fails, is reported and still runs free", async () => {
  const { verdict, log } = await test({ hardware: { enable: async () => { throw new Error("no Line3"); }, fire: () => {} } });
  expect(verdict).toEqual({ sw: "ok", hw: "not-fired" });
  expect(log.slice(-2)).toEqual(["warning: A hardware leg: no Line3", "free run"]);
});

it("says that the preview is frozen when free run does not come back", async () => {
  const freeRun = async () => { throw new Error("busy"); };
  expect((await test({ freeRun, hardware: null })).log.at(-1)).toMatch(/^error: A may be stuck in trigger mode .*busy/);
});

it("names a strobe line that did not go back, with the trigger off", async () => {
  const freeRun = async () => { throw new StrobeLinesError("Strobe lines not restored: Line2 LineMode: locked"); };
  expect((await test({ freeRun, hardware: null })).log.at(-1)).toBe("error: A: Strobe lines not restored: Line2 LineMode: locked");
});

it("says what a failure means, the software path first", () => {
  const ok = { sw: "ok", hw: "ok" } as const, sw = { sw: "fail", hw: "fail" } as const, hw = { sw: "ok", hw: "fail" } as const;
  expect(triggerFailures({ L: ok, R: { sw: "ok", hw: "no-controller" } })).toBeNull();
  expect(triggerFailures({ L: sw, R: hw })).toBe(
    "Trigger self-test — L: camera/stream path (software trigger produced no frame); R: trigger wiring (software ok, hardware pulse produced no frame).");
});

it("names the fovea role that two cameras claim, Left first", () => {
  expect(pairBlockReason(["L", "R", "C", "C", undefined])).toBeNull();
  expect(pairBlockReason(["L", "R", "R"])).toContain("Fovea Right");
  expect(pairBlockReason(["R", "R", "L", "L"])).toContain("Fovea Left");
});
