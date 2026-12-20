// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { aimMirrors } from "@modules/calibrate-dynamics/aim";
import { analyzeFrame } from "@modules/calibrate-dynamics/live-camera";
import { BASELINE_SETTLE_US } from "@modules/calibrate-dynamics/plant";
import { aimTolerancePx, apexPulses, dutyWindow, fitProbe, lockSweepToPulses, mergeBloom, SWING_PERIODS, gainStep, judgeSight, patternProbeVisits, persistentSpots, patternSweep, PATTERN_MIN_DOTS, PATTERN_PITCH_DOTS, PATTERN_TARGET_DOTS,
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
    expect(found).toMatchObject({ pose: NEUTRAL, search: "outside-limit", unaimed: ["L"] });
    expect(found.needs.L!.hi).toBeGreaterThan(5);
    for (const pose of rig.holds) expect(Math.max(Math.abs(pose.left.x), Math.abs(pose.left.y))).toBeLessThanOrEqual(5);
    await rig.close();
  });

  it("aims every eye that can reach and states the need of the pose the aim uses, whatever the limit", async () => {
    const both = { ...settings, eye: "both" as const };
    const sampleBoth = (rig: Awaited<ReturnType<typeof openSimRig>>) => async (pose: typeof NEUTRAL) => {
      await rig.hold(pose, AbortSignal.timeout(1000));
      const views: Partial<Record<LiveEye, ReturnType<typeof judgeSight>>> = {};
      for (const eye of ["L", "R"] as const) {
        const raster = rig.preview(eye)!;
        views[eye] = judgeSight(analyzeFrame(raster, settings.thresholdPct), raster.max,
          { width: 256, height: 192, scale: 1 }, aimTolerancePx(256, 192, true));
      }
      return views;
    };
    const runs = [];
    for (const aimLimitV of [5, 25]) {
      const rig = await openSimRig({ ...both, aimLimitV }, { width: 256, height: 192, led: { L: { x: 7, y: 2 }, R: { x: -3, y: 1 } } });
      runs.push(await aimMirrors(rig, { x: 0, y: 0 }, { ...both, aimLimitV }, 200, sampleBoth(rig)));
      await rig.close();
    }
    const [tight, loose] = runs;
    expect(tight.unaimed).toEqual(["L"]);
    expect(tight.pose.left).toEqual(NEUTRAL.left);
    expect(Math.abs(tight.pose.right.x - -3)).toBeLessThan(0.3);
    expect(loose.unaimed).toEqual([]);
    // Once an eye is aimed the LED's distance is known: one value, not a span.
    for (const run of runs) for (const eye of ["L", "R"] as const) expect(run.needs[eye]!.lo).toBe(run.needs[eye]!.hi);
    expect(tight.needs.L!.lo).toBeCloseTo(loose.needs.L!.lo, 0);
    expect(tight.needs.L!.lo).toBeGreaterThan(5);
  });

  it("ends at neutral when no candidate shows the LED, its need a span over the searched distances", async () => {
    const rig = await openSimRig(settings, { width: 256, height: 192, ledOff: true });
    const found = await aimMirrors(rig, { x: 0, y: 0 }, settings, 200, sample(rig));
    expect(found).toMatchObject({ pose: NEUTRAL, search: "not-found", unaimed: ["L"] });
    expect(found.needs.L!.hi).toBeGreaterThan(found.needs.L!.lo);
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
  const base = { pwmHz: 1000, pxPerV: 28, dotPx: 12.5, dutyPct: 1, roomV: 6, slewVPerMs: 50, filterGain: () => 1 };

  it("parts the dots by the static dot length whatever the drive", () => {
    const sweep = patternSweep(base);
    if ("limit" in sweep) throw new Error("unresolved");
    const pitchEdge = 2 * Math.PI * sweep.hz * sweep.amplitudeV * base.pxPerV / base.pwmHz * Math.cos(PATTERN_HALF_SPAN_RAD);
    expect(pitchEdge / base.dotPx).toBeGreaterThanOrEqual(PATTERN_PITCH_DOTS - 0.1);
    expect(sweep.dots).toBeGreaterThanOrEqual(PATTERN_MIN_DOTS);
    expect(sweep.amplitudeV).toBeLessThanOrEqual(base.roomV);
    expect(sweep.dots).toBe(PATTERN_TARGET_DOTS);
    // The exposure starts before −φ only by its edge guards: the pitch at its start keeps nine tenths of the design.
    const exposed = 2 * Math.PI * lockSweepToPulses(sweep, base.pwmHz, base.dutyPct).exposureUs / (1e6 / sweep.hz);
    const start = exposed - PATTERN_HALF_SPAN_RAD;
    expect(pitchEdge * Math.cos(start) / Math.cos(PATTERN_HALF_SPAN_RAD) / base.dotPx).toBeGreaterThanOrEqual(0.9 * PATTERN_PITCH_DOTS);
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
    const points: { offsetV: number; spot: { x: number; y: number } }[] = [];
    await rig.expose(plan, ({ role, raster }) => {
      const analysis = analyzeFrame(raster()!, settings.thresholdPct);
      if (role.role !== "clock" && role.role !== "smear" && analysis.spots.length === 1)
        points.push({ offsetV: role.offsetV!, spot: analysis.spots[0] });
    }, () => points.length >= 30, AbortSignal.timeout(5000), 5000);
    await rig.close();
    return fitProbe(points)!;
  }

  it("reads the true scale to 0.3% after only the readout: a held window opens once the mirror holds", async () => {
    for (const settleUs of [BASELINE_SETTLE_US, 4000]) {
      const fit = await probeScale(settleUs);
      expect(Math.abs(fit.pxPerV.x / 110 - 1)).toBeLessThan(0.003);
      expect(fit.spreadPct!).toBeLessThan(0.3);
    }
  });
});

describe("Probe line fit", () => {
  it("recovers the travel per volt and widens its spread with scatter", () => {
    const at = (u: number, e = 0) => ({ offsetV: u, spot: { x: 100 + 80 * u + e, y: 50 - 4 * u } });
    const clean = fitProbe([-0.5, -0.25, 0, 0.25, 0.5].map(u => at(u)))!;
    expect(clean.pxPerV.x).toBeCloseTo(80, 9);
    expect(clean.pxPerV.y).toBeCloseTo(-4, 9);
    expect(clean.at(0.5).x).toBeCloseTo(140, 9);
    const noisy = fitProbe([-0.5, -0.25, 0, 0.25, 0.5].map((u, i) => at(u, i % 2 ? 0.5 : -0.5)))!;
    expect(noisy.spreadPct!).toBeGreaterThan(clean.spreadPct!);
    expect(fitProbe([at(0), at(0), at(0)])).toBeNull();
  });
});

describe("Spot persistence", () => {
  it("keeps a spot seen in the previous frame and drops noise that moved", () => {
    const led = { x: 40, y: 30 }, noise = { x: 5, y: 2 };
    expect(persistentSpots([led, noise], undefined)).toHaveLength(2);
    expect(persistentSpots([{ x: 41, y: 31 }, noise], [led, { x: 120, y: 3 }])).toEqual([{ x: 41, y: 31 }]);
    expect(persistentSpots([led], [])).toEqual([]);
  });
});

describe("LED brightness window", () => {
  it("bounds the duty by the clock's detection at the highest gain and the slow ring's turning point at the least", () => {
    const apex = apexPulses(1000, 10, 60, 3);
    expect(apex).toBeGreaterThan(1);
    expect(apex).toBeLessThan(100);
    const window = dutyWindow({ dutyPct: 1, pulseLevel: 0.5, gainDb: 10, gainRange: { min: 0, max: 30 }, apex })!;
    expect(window.min).toBeCloseTo(1 * 0.05 / (0.5 * 10), 6);
    expect(window.max).toBeCloseTo(1 / (0.5 / Math.sqrt(10) * apex * 0.5), 6);
  });
});

describe("Sweep locked to the pulses", () => {
  it("fits a whole number of LED periods in one sweep period, so any whole-period swing samples equal phases", () => {
    const locked = lockSweepToPulses({ hz: 54.75, amplitudeV: 0.3, periodUs: 18265, exposureUs: 5000, dots: 5 }, 1003.2, 1);
    const pulses = locked.periodUs * 1003.2 / 1e6;
    expect(Math.abs(pulses - Math.round(pulses))).toBeLessThan(0.01);
    expect(SWING_PERIODS).toBeGreaterThan(1);
    expect(Math.abs(locked.hz / 54.75 - 1)).toBeLessThan(0.03);
  });
});

describe("Bloom merge", () => {
  it("keeps the brightest spot of a cluster and separate sources apart", () => {
    const spots = [{ x: 10, y: 10, peak: 100 }, { x: 30, y: 12, peak: 900 }, { x: 200, y: 10, peak: 500 }];
    expect(mergeBloom(spots, 40)).toEqual([{ x: 30, y: 12, peak: 900 }, { x: 200, y: 10, peak: 500 }]);
  });
});

