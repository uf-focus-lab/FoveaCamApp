import { describe, expect, it } from "vitest";
import { scanAngles } from "@modules/mirror-link/scan";
import { selectRingJoin } from "@modules/multi-fovea/planner/modes";
import { scheduleVisit } from "@modules/multi-fovea/planner/schedule";
import { demoRig, demoTargets } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { compileVisitMotion } from "@modules/multi-fovea/planner/motion";
import { chooseRingPhaseUs, planRing } from "@modules/multi-fovea/planner/ring";
import { DEFAULT_VISIT_SCAN, visitOffset, type VisitScan } from "@modules/multi-fovea/planner/scan";
import type { Pos } from "@lib/controller-codec";

const periodUs = 20_000, entryUs = 18_000, exitUs = 6_000;
const waveformUs = entryUs + 8_000;
const turn = 2 * Math.PI;
const center = { x: 0, y: 0 };
const radius = Math.PI / 180;
const profile = { ...DEFAULT_VISIT_SCAN, scan_amp: 1 };
const settings = {
  profile, eyes: "stereo" as const, startUs: 0, endUs: waveformUs + periodUs + 8_000 + exitUs,
  waveformUs, entryUs, exitUs, distanceMm: null, baselineMm: 200, shiftRad: 0,
  A2V: { L: (p: Pos) => p, R: (p: Pos) => p },
  maxSamples: 2048, toleranceVolts: 8e-7, voltageLimit: 170, maxSlewVoltsPerMs: 30,
};

function clockOffset(joinUs: number) {
  return (joinUs + waveformUs - entryUs) % periodUs;
}

function radialPoint(p: VisitScan, phase: number, scale: number) {
  const { x, y } = visitOffset(p, phase);
  return { x: x * scale, y: y * scale };
}

describe("bearing-aware ring entry", () => {
  it("joins from three radii out at every bearing without crossing the ring or reversing", () => {
    for (let k = 0; k < 16; k++) {
      const angle = radialPoint(profile, k / 16, 3);
      const previousAngles = { left: angle, right: angle };
      const joinUs = chooseRingPhaseUs({ ...settings, previousAngles, center })!;
      expect(joinUs).toBe(Math.round((k / 16 * periodUs + 4860) % periodUs));
      const { samples } = compileVisitMotion({ ...settings, previous: previousAngles, previousAngles,
        ringOffsetUs: clockOffset(joinUs), aimAt: () => center });
      const approach = samples.filter(s => s.tOffsetUs <= entryUs);
      for (let i = 1; i < approach.length; i++) {
        const a = approach[i - 1].left, b = approach[i].left;
        expect(Math.hypot(b.x, b.y)).toBeGreaterThanOrEqual(radius - 1e-12);
        expect(Math.hypot(b.x, b.y)).toBeLessThanOrEqual(Math.hypot(a.x, a.y) + 1e-12);
        expect(a.x * b.y - a.y * b.x).toBeGreaterThanOrEqual(-1e-12);
        if (i > 1) {
          const p = approach[i - 2].left;
          expect((a.x - p.x) * (b.x - a.x) + (a.y - p.y) * (b.y - a.y)).toBeGreaterThan(0);
        }
      }
      const expected = visitOffset(profile, joinUs / periodUs);
      expect(approach.at(-1)!.left.x).toBeCloseTo(expected.x, 12);
      expect(approach.at(-1)!.left.y).toBeCloseTo(expected.y, 12);
    }
  });

  it("joins a moving, rotated and inverted stereo ellipse with matching velocity and acceleration", () => {
    const shape = { ...profile, scan_ratio: 0.55, scan_axis_deg: 74, scan_invert: true };
    const aimAt = (t: number) => ({ x: 0.07 + 2e-7 * t, y: 0.01 - 3e-7 * t });
    const entryCenter = aimAt(entryUs / 2), distanceMm = 1200, shiftRad = 0.006;
    const left = scanAngles(entryCenter, radialPoint(shape, 0.95, 3), 200, distanceMm, shiftRad).l;
    const right = scanAngles(entryCenter, radialPoint(shape, 1.01, 2), 200, distanceMm, shiftRad).r;
    const previousAngles = { left, right };
    const request = { ...settings, profile: shape, distanceMm, shiftRad, aimAt, previousAngles };
    const joinUs = chooseRingPhaseUs({ ...request, center: entryCenter })!;
    expect(joinUs).toBe(5060);
    const ringOffsetUs = clockOffset(joinUs);
    const exposure = { tOffsetUs: waveformUs, pulseUs: periodUs };
    const { anglesAt, exposure: window } = planRing({ ...request, durationUs: settings.endUs,
      model: request, initial: { position: previousAngles, velocity: { left: center, right: center } },
      exposure, ringOffsetUs });
    expect(window).toEqual(exposure);
    const last = settings.endUs - exitUs;
    const brakeAt = last + exitUs / 2;
    const brakePoint = scanAngles(aimAt(brakeAt), visitOffset(shape, (brakeAt - waveformUs + ringOffsetUs) / periodUs),
      settings.baselineMm, distanceMm, shiftRad);
    expect(anglesAt(settings.endUs)).toEqual({ left: brakePoint.l, right: brakePoint.r });
    const h = 10;
    for (const side of ["left", "right"] as const) {
      for (const axis of ["x", "y"] as const) {
        const p = (k: number) => anglesAt(entryUs + k * h)[side][axis];
        const derivative = (sign: number) => sign * (-3 * p(0) + 4 * p(sign) - p(2 * sign)) / (2 * h);
        const curvature = (sign: number) => (2 * p(0) - 5 * p(sign) + 4 * p(2 * sign) - p(3 * sign)) / h ** 2;
        expect(Math.abs(derivative(-1) - derivative(1))).toBeLessThan(1e-10);
        expect(Math.abs(curvature(-1) - curvature(1))).toBeLessThan(1e-11);
        expect(Math.abs(anglesAt(100)[side][axis] - anglesAt(0)[side][axis])).toBeLessThan(5e-7);
      }
    }
  });

  it("starts a repeat directly from the held angle and stays on the circumference", () => {
    const angle = visitOffset(profile, 0.73);
    const previousAngles = { left: angle, right: angle };
    const joinUs = chooseRingPhaseUs({ ...settings, previousAngles, center })!;
    expect(joinUs).toBe(3600);
    const { samples } = compileVisitMotion({ ...settings, previous: previousAngles, previousAngles,
      ringOffsetUs: clockOffset(joinUs), aimAt: () => center });
    expect(samples[0].angles).toEqual(previousAngles);
    for (const sample of samples) expect(Math.hypot(sample.left.x, sample.left.y)).toBeCloseTo(radius, 12);
  });

  it("continues the incoming angular velocity and smoothly brakes the inactive eye", () => {
    const held = radialPoint(profile, 0.3, 3);
    const previousAngles = { left: held, right: held };
    const eyes = "R";
    const joinUs = chooseRingPhaseUs({ ...settings, eyes, previousAngles, center })!;
    const model = settings;
    const velocity = { left: { x: 0.47, y: 0.31 }, right: { x: 0.13, y: -0.42 } };
    const { anglesAt } = planRing({ ...settings, eyes, model, aimAt: () => center,
      durationUs: settings.endUs, initial: { position: previousAngles, velocity },
      exposure: { tOffsetUs: waveformUs, pulseUs: periodUs }, ringOffsetUs: clockOffset(joinUs) });
    const h = 1;
    for (const side of ["left", "right"] as const) {
      for (const axis of ["x", "y"] as const) {
        const p = (k: number) => anglesAt(k * h)[side][axis];
        const speed = (-3 * p(0) + 4 * p(1) - p(2)) * 1e6 / (2 * h);
        expect(p(0)).toBeCloseTo(held[axis], 12);
        expect(speed).toBeCloseTo(velocity[side][axis], 5);
      }
    }
    const parked = anglesAt(exitUs).left;
    expect(parked).not.toEqual(held);
    expect(anglesAt(entryUs / 2).left).toEqual(parked);
    const compiled = compileVisitMotion({ ...settings, eyes, previous: previousAngles, previousAngles,
      previousVelocity: velocity, aimAt: () => center, ringOffsetUs: clockOffset(joinUs) });
    expect(compiled.handoff.left).toEqual(parked);
    expect(compiled.handoff.velocity.left).toEqual(center);
  });

  it("continues a repeat on the orbit at full speed through the moving handoff", () => {
    const local = { ...settings, markers: [{ tOffsetUs: waveformUs, pulseUs: periodUs }], aimAt: () => center };
    const angle = visitOffset(profile, 0.4);
    const previous = { left: angle, right: angle };
    const first = compileVisitMotion({ ...local, previous, previousAngles: previous });
    const atClose = first.handoff;
    const joinUs = chooseRingPhaseUs({ ...local, center, previousAngles: atClose.position, previousVelocity: atClose.velocity })!;
    const second = compileVisitMotion({ ...local, previous: atClose, previousAngles: atClose.position,
      previousVelocity: atClose.velocity, ringOffsetUs: clockOffset(joinUs) });

    expect(second.samples[0].left).toEqual(atClose.left);
    expect(joinUs).toBe(entryUs % periodUs);
    for (const { tOffsetUs, angles } of second.samples) {
      if (tOffsetUs > entryUs) break;
      const expected = visitOffset(profile, tOffsetUs / periodUs);
      expect(angles.left.x).toBeCloseTo(expected.x, 10);
      expect(angles.left.y).toBeCloseTo(expected.y, 10);
    }
  });

  it("keeps the repeat path close when the tracked center crosses the incoming orbit", () => {
    const position = { left: { x: radius, y: 0 }, right: center };
    const velocity = { left: { x: 0, y: radius * turn * 1e6 / periodUs }, right: center };
    function repeat(delta: number) {
      const aim = { x: delta, y: delta };
      const request = { ...settings, eyes: "L" as const, previousAngles: position, previousVelocity: velocity };
      const join = chooseRingPhaseUs({ ...request, center: aim })!;
      return planRing({ ...request, model: settings, initial: { position, velocity }, aimAt: () => aim,
        durationUs: settings.endUs, exposure: { tOffsetUs: waveformUs, pulseUs: periodUs },
        ringOffsetUs: clockOffset(join) });
    }
    const baseline = repeat(0);
    for (const delta of [-radius / 100, radius / 100]) {
      const path = repeat(delta);
      const start = path.anglesAt(0).left, next = path.anglesAt(1).left;
      expect(start.x).toBeCloseTo(position.left.x, 12);
      expect(start.y).toBeCloseTo(0, 12);
      for (const axis of ["x", "y"] as const) {
        const slope = (-3 * start[axis] + 4 * next[axis] - path.anglesAt(2).left[axis]) * 5e5;
        expect(slope).toBeCloseTo(velocity.left[axis], 5);
      }
      for (let t = 0; t <= waveformUs + periodUs; t += 100) {
        const a = baseline.anglesAt(t).left, b = path.anglesAt(t).left;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(3 * Math.abs(delta));
        if (t >= entryUs) expect(Math.hypot(b.x - delta, b.y - delta)).toBeCloseTo(radius, 10);
      }
    }
  });

  it("keeps the tangent join smooth through the old phase boundary", () => {
    const rig = { ...demoRig(), entryUs, exitUs };
    const program = { kind: "ring" as const, profile };
    const target = new TargetRoster().add({ ...demoTargets()[1], distanceMm: null, program });
    const previous = { left: { x: radius, y: 0 }, right: center };
    const schedule = (handoffUs: number) => {
      const input = { ...rig, eyes: target.eyes, program, previous: {}, previousEndUs: 40_000, handoffUs, bankFreeUs: 0 };
      const ringJoinPhaseUs = selectRingJoin(rig, target, previous, () => center, scheduleVisit(input));
      return scheduleVisit({ ...input, ringJoinPhaseUs });
    };
    const before = schedule(33_999), exact = schedule(34_000), after = schedule(34_001);
    expect([before, exact, after].every(s => s.directHandoff)).toBe(true);
    expect(exact.waveformUs - before.waveformUs).toBe(1);
    const join = (s: typeof before) => s.startUs + s.entryUs - s.waveformUs + s.ringOffsetUs;
    expect(Math.abs(join(exact) - join(before))).toBeLessThan(5);
    expect(after.waveformUs - exact.waveformUs).toBe(1);
    expect(after.ringOffsetUs).toBe(exact.ringOffsetUs);
  });

  it("blends an incoming tangent into a new approach across the old radial cutoff", () => {
    const speed = radius * turn * 1e6 / periodUs;
    const velocity = { left: { x: 0, y: speed }, right: center };
    function approach(scale: number) {
      const position = { left: { x: radius * scale, y: 0 }, right: center };
      const request = { ...settings, eyes: "L" as const, previousAngles: position, previousVelocity: velocity };
      const join = chooseRingPhaseUs({ ...request, center })!;
      return planRing({ ...request, model: settings, initial: { position, velocity }, aimAt: () => center,
        durationUs: settings.endUs, exposure: { tOffsetUs: waveformUs, pulseUs: periodUs },
        ringOffsetUs: clockOffset(join) });
    }
    const before = approach(1.24999), after = approach(1.25001);
    for (let t = 0; t <= waveformUs + periodUs; t += 100) {
      const a = before.anglesAt(t).left, b = after.anglesAt(t).left;
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(radius / 1000);
    }
  });
});
