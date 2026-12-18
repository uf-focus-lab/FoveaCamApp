// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { aimMirrors } from "@modules/calibrate-dynamics/aim";
import { analyzeFrame } from "@modules/calibrate-dynamics/live-camera";
import { BASELINE_SETTLE_US } from "@modules/calibrate-dynamics/plant";
import { aimTolerancePx, gainStep, judgeSight, patternProbeVisits, patternSweep, PATTERN_MIN_DOTS, PATTERN_PITCH_DOTS,
  PATTERN_HALF_SPAN_RAD, smearCentre, smearRoom } from "@modules/calibrate-dynamics/procedure";
import { openSimRig, type SimOptions } from "@modules/calibrate-dynamics/sim-rig";
import { NEUTRAL, type LiveEye, type LiveSettings } from "@modules/calibrate-dynamics/study";

const settings: LiveSettings = { source: "sim", study: "quick", eye: "L", autoAlign: true, hz: 1000, dutyPct: 1,
  thresholdPct: 3, amplitudeV: 0.5, gainDb: 14 };

async function look(options: SimOptions, at = NEUTRAL, gainDb = 14) {
  const rig = await openSimRig({ ...settings, gainDb }, { width: 256, height: 192, ...options });
  await rig.hold(at, AbortSignal.timeout(1000));
  const raster = rig.preview("L")!;
  const view = judgeSight(analyzeFrame(raster, settings.thresholdPct), raster.max,
    { width: 256, height: 192, scale: 1 }, aimTolerancePx(256, 192, true));
  await rig.close();
  return view;
}

describe("Aim spot detection against the frame's noise", () => {
  it("finds no LED in noise alone, even with hot pixels and high gain", async () => {
    for (const gainDb of [14, 30])
      expect(await look({ ledOff: true, hotPixels: 12 }, NEUTRAL, gainDb)).toMatchObject({ rejection: "none", spot: null, faint: null });
  });

  it("finds exactly one spot with hot pixels beside the LED", async () => {
    const view = await look({ hotPixels: 12 }, { left: { x: 0.4, y: -0.25 }, right: NEUTRAL.right });
    expect(view.rejection).toBeNull();
    expect(view.spot).toBeTruthy();
  });

  it("reads over-gain as saturated and steps the gain down", async () => {
    const view = await look({}, { left: { x: 0.4, y: -0.25 }, right: NEUTRAL.right }, 34);
    expect(view.rejection).toBe("saturated");
    expect(gainStep(view)).toBeLessThan(0);
  });

  it("steps the gain up from a weak spot and holds it in band", async () => {
    const weak = await look({}, { left: { x: 0.4, y: -0.25 }, right: NEUTRAL.right }, 0);
    expect(gainStep(weak)).toBeGreaterThan(0);
    const good = await look({}, { left: { x: 0.4, y: -0.25 }, right: NEUTRAL.right }, 14);
    expect(good.rejection).toBeNull();
    expect(gainStep(good)).toBe(0);
  });
});

describe("Aim search limit", () => {
  const sample = (rig: Awaited<ReturnType<typeof openSimRig>>) => async (pose: typeof NEUTRAL) => {
    await rig.hold(pose, AbortSignal.timeout(1000));
    const views: Partial<Record<LiveEye, ReturnType<typeof judgeSight>>> = {};
    const raster = rig.preview("L")!;
    views.L = judgeSight(analyzeFrame(raster, settings.thresholdPct), raster.max,
      { width: 256, height: 192, scale: 1 }, aimTolerancePx(256, 192, true));
    return views;
  };

  it("never commands past the aim limit and ends at neutral when the LED lies beyond it", async () => {
    const rig = await openSimRig({ ...settings, aimLimitV: 5 }, { width: 256, height: 192, led: { L: { x: 7, y: 2 } } });
    const found = await aimMirrors(rig, { x: 0, y: 0 }, { ...settings, aimLimitV: 5 }, 200, sample(rig));
    expect(found).toEqual({ pose: NEUTRAL, search: "outside-limit" });
    for (const pose of rig.holds) expect(Math.max(Math.abs(pose.left.x), Math.abs(pose.left.y))).toBeLessThanOrEqual(5);
    await rig.close();
  });

  it("ends at neutral when no candidate shows the LED", async () => {
    const rig = await openSimRig(settings, { width: 256, height: 192, ledOff: true });
    expect(await aimMirrors(rig, { x: 0, y: 0 }, settings, 200, sample(rig))).toEqual({ pose: NEUTRAL, search: "not-found" });
    await rig.close();
  });

  it("refuses a hold beyond the aim limit", async () => {
    const rig = await openSimRig({ ...settings, aimLimitV: 5 }, { width: 256, height: 192 });
    await expect(rig.hold({ left: { x: 6, y: 0 }, right: NEUTRAL.right }, AbortSignal.timeout(1000))).rejects.toThrow(/aim limit/);
    await rig.close();
  });

  it("tries poses nearest neutral first", async () => {
    const rig = await openSimRig(settings, { width: 256, height: 192, led: { L: { x: 3, y: 1 } } });
    const found = await aimMirrors(rig, { x: 0, y: 0 }, settings, 200, sample(rig));
    expect(found.search).toBe("aimed");
    const reach = rig.holds.map(p => Math.max(Math.abs(p.left.x), Math.abs(p.left.y)));
    expect(reach[0]).toBe(0);
    await rig.close();
  });
});

describe("Pattern sweep", () => {
  const base = { pwmHz: 1000, pxPerV: 28, dotPx: 12.5, roomV: 6, slewVPerMs: 50, filterGain: () => 1 };

  it("parts the dots by the static dot length whatever the drive", () => {
    const sweep = patternSweep(base);
    if ("limit" in sweep) throw new Error("unresolved");
    const pitchEdge = 2 * Math.PI * sweep.hz * sweep.amplitudeV * base.pxPerV / base.pwmHz * Math.cos(PATTERN_HALF_SPAN_RAD);
    expect(pitchEdge / base.dotPx).toBeGreaterThanOrEqual(PATTERN_PITCH_DOTS - 0.1);
    expect(sweep.dots).toBeGreaterThanOrEqual(PATTERN_MIN_DOTS);
    expect(sweep.amplitudeV).toBeLessThanOrEqual(base.roomV);
  });

  it("names the travel or the speed when no sweep parts the dots", () => {
    expect(patternSweep({ ...base, roomV: 0.5 })).toMatchObject({ limit: "travel", suggestedHz: null });
    const speed = patternSweep({ ...base, slewVPerMs: 0.5 });
    expect(speed).toMatchObject({ limit: "speed" });
    expect((speed as { suggestedHz: number }).suggestedHz).toBeLessThan(1000);
  });
});

describe("Pattern swing room", () => {
  it("moves the swing off an aim near the limit while the window stays in frame", () => {
    const room = smearRoom(17.7, 20, 21);
    expect(room).toBeGreaterThan(2.3);
    const centre = smearCentre(-17.7, 20, room);
    expect(centre - room).toBeGreaterThanOrEqual(-20 - 1e-9);
    expect(Math.abs(centre + 17.7) + Math.sin(PATTERN_HALF_SPAN_RAD) * room).toBeLessThanOrEqual(21 + 1e-9);
    expect(smearCentre(3, 20, 2)).toBe(3);
  });

  it("keeps the swing where the frame allows when the frame is the narrower bound", () => {
    expect(smearRoom(0, 20, 1)).toBeCloseTo(1 / Math.sin(PATTERN_HALF_SPAN_RAD));
  });
});

describe("Held probe timing on the simulated plant", () => {
  async function probeScale(settleUs: number) {
    const rig = await openSimRig(settings, { width: 256, height: 192 });
    await rig.arm(AbortSignal.timeout(1000));
    const center = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };
    const plan = patternProbeVisits(settings, center, { L: 0.25, R: 0.25 }, { L: settleUs, R: settleUs });
    const got: Record<"low" | "high", { x: number; y: number }[]> = { low: [], high: [] };
    await rig.expose(plan, ({ role, analysis }) => {
      if ((role.role === "low" || role.role === "high") && analysis.spots.length === 1) got[role.role].push(analysis.spots[0]);
    }, () => got.low.length >= 4 && got.high.length >= 4, AbortSignal.timeout(5000), 5000);
    await rig.close();
    const mean = (ps: { x: number; y: number }[]) => ps.reduce((a, p) => a + p.x, 0) / ps.length;
    return (mean(got.high) - mean(got.low)) / 0.5;
  }

  it("reads the true scale after only the readout: a held window opens once the mirror holds", async () => {
    expect(Math.abs(await probeScale(BASELINE_SETTLE_US) / 110 - 1)).toBeLessThan(0.01);
    expect(Math.abs(await probeScale(4000) / 110 - 1)).toBeLessThan(0.01);
  });
});
