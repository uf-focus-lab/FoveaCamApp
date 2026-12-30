// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What an eye of a running scan goes back to, is labelled with, carries over and is blamed for.

import { describe, expect, it } from "vitest";
import {
  firstPassNs, fliesOther, flownOf, flownVergence, isRefused, isSilent, NO_OK_PERIODS, phaseOf, revisionInForce, stepBack,
  type EyeRun, type Flown,
} from "@modules/mirror-link/eye-run";
import { EXPOSE_LEAD_NS } from "@lib/camera-timing";
import type { EyeScanPlan } from "@modules/mirror-link/scan-program";

const plan = (hz: number, amp = 1, fastest?: { periodUs: number }) => ({
  profile: { hz, amp }, shape: { kind: "ellipse", amp }, fastest, periodUs: 1e6 / hz,
}) as unknown as EyeScanPlan;
const flown = (plan: EyeScanPlan, stateRevision: number, change: Partial<Flown> = {}): Flown => ({
  plan, applied: { periodUs: plan.periodUs, windows: [{ pulseUs: 300 }, { pulseUs: 500 }] } as unknown as Flown["applied"],
  center: { x: 0, y: 0 }, referenceNs: 1_000n, anchorNs: 1_500n, keptTurns: false, stateRevision, ...change,
});

describe("a replan the planner refuses late", () => {
  const before = flown(plan(50), 1), late = flown(plan(50, 9), 2);
  const running = { ...late, timing: {}, requests: [7], previous: null, refused: null } as unknown as EyeRun;

  it("goes back to the whole scan flown before it, and is not sent again", () => {
    const back = { ...running, ...stepBack(running, late, before) };
    expect(flownOf(back)).toEqual(before);
    expect(back.requests).toEqual([7]);
    expect(isRefused(back, late.plan, late.center, true)).toBe(true);
    expect(isRefused(back, late.plan, late.center, false)).toBe(true);
    expect(isRefused(back, plan(50, 8), late.center, false)).toBe(false);
    expect(isRefused(back, late.plan, { x: 1, y: 0 }, false)).toBe(false);
  });

  it("on an earlier path's turns is tried on its own once the edit settles", () => {
    const { refused } = { ...running, ...stepBack(running, { ...late, keptTurns: true }, before) };
    expect(isRefused({ refused }, late.plan, late.center, true)).toBe(true);
    expect(isRefused({ refused }, late.plan, late.center, false)).toBe(false);
  });

  it("does not take back the newer edit that flies; refused too, that one goes back past the first", () => {
    const newer = flown(plan(50, 2), 3), eye = { ...running, ...newer, previous: flownOf(late) };
    const after = { ...eye, ...stepBack(eye, late, before) };
    expect(flownOf(after)).toEqual(newer);
    expect(after.refused).toBeNull();
    expect(after.previous).toEqual(before);
    expect(flownOf({ ...after, ...stepBack(after, newer, after.previous!) })).toEqual(before);
  });

  it("changes nothing once the newer edit was accepted for good", () => {
    expect(stepBack({ plan: plan(50, 2), previous: null }, late, before)).toEqual({});
  });
});

it("nothing is refused before the planner refused something", () => {
  expect(isRefused({ refused: null }, plan(50), { x: 0, y: 0 }, true)).toBe(false);
});

describe("the settings a frame is labelled with", () => {
  it("hold from one period and the longest window after the last of the requests, the edit and the settle", () => {
    const eye = { settledAtNs: 100n, applied: flown(plan(50), 1).applied }, pass = 20_500_000n;
    expect(firstPassNs(eye)).toBe(100n + pass);
    expect(firstPassNs(eye, 90n, 300n)).toBe(300n + pass);
    expect(firstPassNs(eye, 400n, 300n)).toBe(400n + pass);
  });

  it("are those asked for, those last flown after a refusal, and none while the edit is on its way", () => {
    const t = { flown: 4, asked: 6 };
    expect(revisionInForce({ ...t, edited: false, refused: false })).toBe(6);
    expect(revisionInForce({ ...t, edited: false, refused: true })).toBe(6);
    expect(revisionInForce({ ...t, edited: true, refused: true })).toBe(4);
    expect(revisionInForce({ ...t, edited: true, refused: false })).toBeNull();
  });

  it("state the vergence flown: what the running loop reached, not what was set before it", () => {
    const set = { verge: 0.3, shift: 0 }, reached = { verge: 0.4, shift: 0.1 };
    expect(flownVergence({ engaged: true, set, reached })).toBe(reached);
    expect(flownVergence({ engaged: false, set, reached })).toBe(set);
  });

  it("are others as soon as the profile, the turns or the centre differ", () => {
    const eye = flown(plan(50), 1), here = { x: 0, y: 0 };
    expect(fliesOther(eye, plan(50), here)).toBe(false);
    expect(fliesOther(eye, plan(60), here)).toBe(true);
    expect(fliesOther(eye, plan(50, 1, { periodUs: 20_000 }), here)).toBe(true);
    expect(fliesOther(eye, plan(50), { x: 0, y: 0.1 })).toBe(true);
  });
});

it("a new rate joins the eye that already runs at it, else carries on from its own phase", () => {
  const eye = { plan: plan(50), referenceNs: 1n }, other = { plan: plan(40), referenceNs: 2n };
  expect(phaseOf(plan(50, 3), eye, { ...other, plan: plan(50) })).toEqual({ referenceNs: 1n });
  expect(phaseOf(plan(40), eye, other)).toEqual({ referenceNs: 2n });
  expect(phaseOf(plan(80), eye, other)).toEqual({ referenceNs: 1n, carryPhase: { fromUs: 20_000, toUs: 12_500 } });
});

it("an eye is silent only past ten periods and the lead since its last exposure or the last edit", () => {
  const limit = BigInt(NO_OK_PERIODS) * 20_000_000n + EXPOSE_LEAD_NS;
  expect(isSilent(5n, 0n, 5n + limit, 20_000)).toBe(false);
  expect(isSilent(5n, 0n, 6n + limit, 20_000)).toBe(true);
  expect(isSilent(5n, 100n, 100n + limit, 20_000)).toBe(false);
  expect(isSilent(5n, 100n, 101n + limit, 20_000)).toBe(true);
  expect(isSilent(undefined, 100n, 1n << 60n, 20_000)).toBe(false);
});
