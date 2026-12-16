import { describe, it, expect } from "vitest";
import { DEFAULT_VISIT_SCAN } from "@modules/multi-fovea/planner/scan";
import { patternOffset, scanAngles } from "@modules/mirror-link/scan";
import type { Pos } from "@lib/controller-codec";
import { compileVisitMotion, EntrySlewError } from "@modules/multi-fovea/planner/motion";
import { clipToField, inField, steeringField } from "@modules/multi-fovea/planner/field";
import { planTrajectory, type ScanParameters } from "@modules/multi-fovea/planner/modes";
import { scheduleVisit } from "@modules/multi-fovea/planner/schedule";
import { demoRig } from "@modules/multi-fovea/planner/simulation";

const calibration = {
  L: ({ x, y }: Pos) => ({ x: x * 220 + x ** 3 * 1300, y: y * 200 }),
  R: ({ x, y }: Pos) => ({ x: x * 155, y: y * 195 + y ** 2 * 600 }),
};

const origin = { x: 0, y: 0 };
const scan = { ...DEFAULT_VISIT_SCAN, scan_amp: 1.5 };
const request: Parameters<typeof compileVisitMotion>[0] = {
  profile: scan, eyes: "stereo", previous: { left: { x: -2, y: 4 }, right: { x: 2, y: 3 } },
  startUs: 100_000, waveformUs: 106_000, endUs: 128_000, entryUs: 6000, exitUs: 2000,
  baselineMm: 200, distanceMm: 4500, shiftRad: 0.001, A2V: calibration,
  aimAt: () => origin, maxSamples: 2048, toleranceVolts: 0.003, voltageLimit: 170,
  maxSlewVoltsPerMs: 30,
};

const angularPrograms: Array<{ program: ScanParameters["program"]; startUs: number; pulseUs: number }> = [
  { program: { kind: "object", exposureUs: 2_000 }, startUs: 26_000, pulseUs: 2_000 },
  { program: { kind: "ring", autoTiming: true, profile: DEFAULT_VISIT_SCAN }, startUs: 21_000, pulseUs: 20_000 },
  { program: { kind: "strip", profile: { ...DEFAULT_VISIT_SCAN, scan_mode: "linear", scan_window: [.2, .8] } },
    startUs: 22_000, pulseUs: 12_000 },
];

describe.each(angularPrograms)("angular $program.kind trajectory", ({ program, startUs, pulseUs }) => {
  it.each([-5_350, 5_350])("honors launch velocity and contains the exposure at offset %i µs", triggerDelayUs => {
    const initial = {
      position: { left: { x: -0.012, y: 0.022 }, right: { x: 0.016, y: 0.028 } },
      velocity: { left: { x: 0.1, y: -0.3 }, right: { x: -0.2, y: 0.35 } },
    };
    const model = { entryUs: 18_000, exitUs: 6_000, objectSettleUs: 8_000, triggerDelayUs,
      kinetics: { ringLeadUs: 3_000 }, baselineMm: 200, shiftRad: 0 };
    const path = planTrajectory(initial, model, { eyes: "stereo", distanceMm: null,
      aimAt: t => ({ x: 0.007 + 0.12 * t / 1e6, y: -0.002 }), program });
    const earliestOpenUs = startUs + (program.kind === "strip" ? triggerDelayUs : Math.max(0, triggerDelayUs));
    const { tOffsetUs: openUs } = path.exposure;
    const closeUs = openUs + pulseUs;
    expect(path.exposure.pulseUs).toBe(pulseUs);
    if (program.kind === "ring") {
      expect(openUs).toBeGreaterThanOrEqual(earliestOpenUs);
      expect(openUs).toBeLessThan(earliestOpenUs + pulseUs);
      expect(path.durationUs - closeUs).toBe(model.exitUs);
    } else expect(openUs).toBe(earliestOpenUs);
    expect(closeUs).toBeLessThan(path.durationUs);
    expect(path.knots.has(openUs) && path.knots.has(closeUs)).toBe(true);
    const handoffUs = program.kind === "strip" ? Math.max(closeUs, 38_000) : closeUs;
    expect(path.handoff.tOffsetUs).toBe(handoffUs);
    expect(path.handoff.position).toEqual(path.anglesAt(handoffUs));

    const start = path.anglesAt(0), next = path.anglesAt(1);
    const beforeEnd = path.anglesAt(path.durationUs - 1), end = path.anglesAt(path.durationUs);
    for (const eye of ["left", "right"] as const) {
      for (const axis of ["x", "y"] as const) {
        expect(start[eye][axis]).toBeCloseTo(initial.position[eye][axis], 10);
        expect(1e6 * (next[eye][axis] - start[eye][axis])).toBeCloseTo(initial.velocity[eye][axis], 5);
        expect(1e6 * (end[eye][axis] - beforeEnd[eye][axis])).toBeCloseTo(0, 5);
        const position = (t: number) => path.anglesAt(handoffUs + t)[eye][axis];
        expect(path.handoff.velocity[eye][axis]).toBeCloseTo(250_000 * (position(2) - position(-2)), 5);
      }
    }
  });
});

describe("finite visits", () => {
  it("holds object motion through both markers and hands off after the right exposure", () => {
    const schedule = scheduleVisit({ ...demoRig(), eyes: "stereo", previous: {}, bankFreeUs: 0, previousEndUs: 0,
      triggerDelayUs: -500, program: { kind: "object", exposureUs: 2_000, rightExposureUs: 4_000 } });
    const { samples, handoff } = compileVisitMotion({ ...request, ...schedule });
    const edges = schedule.markers.flatMap(({ tOffsetUs, pulseUs }) => [tOffsetUs, tOffsetUs + pulseUs]);
    expect(handoff.tOffsetUs).toBe(edges[3]);
    expect(samples.map(s => s.tOffsetUs)).toEqual(expect.arrayContaining(edges));
  });

  it("closes the ring at the delayed shutter edge with motion on both sides", () => {
    const schedule = scheduleVisit({ ...demoRig(), eyes: "L", previous: {}, bankFreeUs: 0, previousEndUs: 0,
      triggerDelayUs: 5350, program: { kind: "ring", profile: scan, autoTiming: true } });
    const { samples } = compileVisitMotion({ ...request, ...schedule });
    const { tOffsetUs, pulseUs } = schedule.markers[0];
    const open = samples.findIndex(s => s.tOffsetUs === tOffsetUs);
    const close = samples.findIndex(s => s.tOffsetUs === tOffsetUs + pulseUs);
    for (const axis of ["x", "y"] as const) {
      expect(samples[close].left[axis]).toBeCloseTo(samples[open].left[axis], 9);
    }
    expect(samples[open - 1].left).not.toEqual(samples[open].left);
    expect(samples[close + 1].left).not.toEqual(samples[close].left);
  });

  it.each([5350, -20_000])("executes a complete 200 Hz ring under a %i µs shutter offset", triggerDelayUs => {
    const volts = ({ x, y }: Pos) => ({ x: 2050 * x, y: 2050 * y });
    const previous = { left: origin, right: origin };
    const profile = { ...scan, scan_hz: 200, scan_amp: 0.03 };
    const schedule = scheduleVisit({ ...demoRig(), eyes: "stereo", previous: {}, bankFreeUs: 0, previousEndUs: 0,
      entryUs: 18_000, exitUs: 6_000, triggerDelayUs, kinetics: { ringLeadUs: 3000 },
      program: { kind: "ring", profile, autoTiming: true } });
    const { samples, handoff, peakSlewVoltsPerMs } = compileVisitMotion({ ...request, ...schedule, previous,
      A2V: { L: volts, R: volts }, distanceMm: null, shiftRad: 0, maxSlewVoltsPerMs: 1.5 });
    const { tOffsetUs, pulseUs } = schedule.markers[0];
    const open = samples.find(s => s.tOffsetUs === tOffsetUs)!;
    expect(pulseUs).toBe(5000);
    expect(handoff.tOffsetUs).toBe(tOffsetUs + pulseUs);
    expect(handoff.left.x).toBeCloseTo(open.left.x, 10);
    expect(handoff.left.y).toBeCloseTo(open.left.y, 10);
    expect(Math.hypot(handoff.velocity.left.x, handoff.velocity.left.y)).toBeCloseTo(0.03 * Math.PI / 180 * 200 * 2 * Math.PI, 7);
    expect(samples.at(-1)!.tOffsetUs).toBe(schedule.endUs - schedule.startUs);
    expect(peakSlewVoltsPerMs).toBeLessThan(1.5);
  });

  it("executes the full 200 Hz strip waveform with shutter delay beyond one period", () => {
    const volts = ({ x, y }: Pos) => ({ x: 2050 * x, y: 2050 * y });
    const previous = { left: origin, right: origin };
    const profile = { ...scan, scan_mode: "linear" as const, scan_hz: 200, scan_amp: 0.09 };
    const triggerDelayUs = 5350;
    const schedule = scheduleVisit({ ...demoRig(), eyes: "stereo", previous: {}, bankFreeUs: 0, previousEndUs: 0,
      entryUs: 18_000, exitUs: 6_000, triggerDelayUs, program: { kind: "strip", profile } });
    const { samples, handoff, peakSlewVoltsPerMs } = compileVisitMotion({ ...request, ...schedule, previous,
      A2V: { L: volts, R: volts }, distanceMm: null, shiftRad: 0, maxSlewVoltsPerMs: 1.5 });
    const { tOffsetUs, pulseUs } = schedule.markers[0];
    const first = samples.find(s => s.tOffsetUs === tOffsetUs - triggerDelayUs)!;
    const last = samples.find(s => s.tOffsetUs === tOffsetUs + pulseUs - triggerDelayUs)!;
    expect(pulseUs).toBe(5000);
    expect(first.angles.left.y).toBeCloseTo(-0.09 * Math.PI / 180, 10);
    expect(last.angles.left.y).toBeCloseTo(0.09 * Math.PI / 180, 10);
    expect(handoff.tOffsetUs).toBe(tOffsetUs + pulseUs);
    expect(peakSlewVoltsPerMs).toBeLessThan(1.5);
  });

  it("tracks motion throughout a calibrated stereo scan, including nonlinear A2V", () => {
    const aimAt = (t: number) => ({ x: (t - request.startUs) / 1e6, y: -0.03 });
    const { samples, estimatedMaxErrorVolts } = compileVisitMotion({ ...request, aimAt });
    expect(samples[0]).toMatchObject({ tOffsetUs: 0, ...request.previous });
    expect(samples.at(-1)?.tOffsetUs).toBe(28_000);
    expect(estimatedMaxErrorVolts).toBeLessThanOrEqual(request.toleranceVolts);
    let peakError = 0;
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1], b = samples[i];
      expect(a.tOffsetUs).toBeLessThan(b.tOffsetUs);
      if (a.tOffsetUs < 6000 || b.tOffsetUs > 26_000) continue;
      const t = Math.floor((a.tOffsetUs + b.tOffsetUs) / 2);
      const f = (t - a.tOffsetUs) / (b.tOffsetUs - a.tOffsetUs);
      const offset = patternOffset("ellipse", (t - 6000) / 20_000, 0, scan.scan_amp, 1);
      const angles = scanAngles(aimAt(request.startUs + t), offset, request.baselineMm, request.distanceMm!, request.shiftRad);
      const target = { left: calibration.L(angles.l), right: calibration.R(angles.r) };
      for (const eye of ["left", "right"] as const) {
        for (const axis of ["x", "y"] as const) {
          const interpolated = a[eye][axis] * (1 - f) + b[eye][axis] * f;
          peakError = Math.max(peakError, Math.abs(interpolated - target[eye][axis]));
        }
      }
    }
    expect(peakError).toBeGreaterThan(0);
    expect(peakError).toBeLessThanOrEqual(request.toleranceVolts);
  });

  it("keeps transferring as a linear launch begins", () => {
    const profile = { ...DEFAULT_VISIT_SCAN, scan_mode: "linear" as const };
    const position = { left: { x: -.04, y: 0 }, right: origin };
    const velocity = { left: { x: .1, y: 0 }, right: origin };
    const model = { entryUs: 20_000, exitUs: 6_000, baselineMm: 200, shiftRad: 0, transferRampUs: 3_000 };
    const { anglesAt } = planTrajectory({ position, velocity }, model,
      { eyes: "L", distanceMm: null, aimAt: () => origin, program: { kind: "strip", profile } });
    const launchUs = model.entryUs - 2_500;
    expect(anglesAt(launchUs + 1).left.x).toBeGreaterThan(anglesAt(launchUs - 1).left.x);
    expect((anglesAt(launchUs + 1).left.x - anglesAt(launchUs - 1).left.x) * 5e5).toBeGreaterThan(.1);
  });

  it("preserves the linear endpoint, brakes forward and holds the idle eye", () => {
    const profile = { ...scan, scan_mode: "linear" as const };
    const { samples } = compileVisitMotion({ ...request, profile, eyes: "R", distanceMm: Infinity, shiftRad: 0 });
    expect(samples.every(s => s.left.x === request.previous.left.x && s.left.y === request.previous.left.y)).toBe(true);
    const finish = samples.find(s => s.tOffsetUs === 26_000)!;
    expect(finish.right.y).toBeCloseTo(calibration.R({ x: 0, y: scan.scan_amp * Math.PI / 180 }).y, 10);
    expect(samples.at(-1)!.right.y).toBeGreaterThan(finish.right.y);
  });

  it("retains exact trigger edges for a moving hold and rejects a stale prediction", () => {
    const hold = { ...request, profile: null, markers: [{ tOffsetUs: 8401, pulseUs: 2000 }] };
    const aimAt = (t: number) => ({ x: (t - hold.startUs) / 1e6, y: 0 });
    const { samples, handoff } = compileVisitMotion({ ...hold, aimAt });
    const open = samples.find(s => s.tOffsetUs === 8401)!;
    const close = samples.find(s => s.tOffsetUs === 10401)!;
    expect(close.left.x).toBeGreaterThan(open.left.x);
    expect(handoff).toEqual({ tOffsetUs: close.tOffsetUs, left: close.left, right: close.right,
      position: close.angles, velocity: expect.objectContaining({ left: expect.objectContaining({ y: 0 }) }) });
    expect(() => compileVisitMotion({ ...hold, aimAt: t => t > 110000 ? undefined : aimAt(t) })).toThrow(/prediction/);
  });

  it.each([
    { triggerDelayUs: -9000, scanWindow: [0.05, 0.30] as const, closeOffsetUs: -3000 },
    { triggerDelayUs: 9200, scanWindow: [0.7, 0.95] as const, closeOffsetUs: 28200 },
  ])("keeps the strip shutter edges at offset $triggerDelayUs µs and finishes the sweep before handoff", ({ triggerDelayUs, scanWindow, closeOffsetUs }) => {
    const program: ScanParameters["program"] = { kind: "strip",
      profile: { ...scan, scan_mode: "linear", scan_window: [...scanWindow] } };
    const schedule = scheduleVisit({ ...demoRig(), eyes: "L", previous: {}, bankFreeUs: 0, previousEndUs: 0,
      program, triggerDelayUs });
    const { handoff, samples } = compileVisitMotion({ ...request, ...schedule, aimAt: () => origin, distanceMm: null });
    const waveformUs = schedule.waveformUs - schedule.startUs;
    const closeUs = waveformUs + closeOffsetUs;
    const handoffUs = Math.max(closeUs, waveformUs + schedule.periodUs);
    expect(samples.some(s => s.tOffsetUs === closeUs)).toBe(true);
    const atHandoff = samples.find(s => s.tOffsetUs === handoffUs)!;
    expect(handoff.tOffsetUs).toBe(handoffUs);
    expect(handoff.left).toEqual(atHandoff.left);
    expect(handoff.position).toEqual(atHandoff.angles);
    expect(Math.abs(handoff.velocity.left.y)).toBeGreaterThan(0);
    expect(samples.at(-1)!.tOffsetUs).toBeGreaterThan(closeUs);
  });

  it("requests a longer approach only when the exposed motion and braking fit", () => {
    const far = { ...request, previous: { left: { x: -135, y: 0 }, right: origin } };
    expect(() => compileVisitMotion(far)).toThrow(EntrySlewError);
    expect(() => compileVisitMotion({ ...far, maxSlewVoltsPerMs: 1 })).toThrow(/Scan exceeds the 1 V\/ms rolling slew limit on (left|right) [XY]\. Reduce amplitude or frequency/);
  });

  it("rejects an unreachable orbit or insufficient knot storage without clamping", () => {
    expect(() => compileVisitMotion({ ...request, voltageLimit: 10 })).toThrow(/voltage/);
    expect(() => compileVisitMotion({ ...request, maxSamples: 12 })).toThrow(/sample/);
  });
});

it("applies the nonlinear calibration after interpolation of a rest-to-rest angular transfer", () => {
  const { samples } = compileVisitMotion({ ...request, profile: null, distanceMm: Infinity, shiftRad: 0,
    previous: { left: origin, right: origin }, aimAt: () => ({ x: .08, y: .06 }) });
  const midpoint = samples.find(s => s.tOffsetUs === request.entryUs / 2)!;
  expect(midpoint.left.x).toBeCloseTo(calibration.L({ x: .04, y: .03 }).x, 9);
  expect(midpoint.right.y).toBeCloseTo(calibration.R({ x: .04, y: .03 }).y, 9);
});

it("fits a fast calibrated transfer by cruising below the same voltage slew limit", () => {
  const volts = ({ x, y }: Pos) => ({ x: 1000 * x, y: 1000 * y });
  const input = { ...request, profile: null, distanceMm: null, shiftRad: 0,
    A2V: { L: volts, R: volts }, previous: { left: origin, right: origin },
    waveformUs: 108_000, entryUs: 8_000, markers: [{ tOffsetUs: 8_000, pulseUs: 10_000 }],
    aimAt: () => ({ x: 0.038, y: 0 }), maxSlewVoltsPerMs: 8 };
  expect(() => compileVisitMotion(input)).toThrow(EntrySlewError);
  const motion = compileVisitMotion({ ...input, transferRampUs: 3_000 });
  expect(motion.peakSlewVoltsPerMs).toBeCloseTo(7.6, 5);
  expect(motion.samples.find(sample => sample.tOffsetUs === 8_000)?.left.x).toBe(38);
  expect(motion.handoff.tOffsetUs).toBe(18_000);
});

it.each(["ring", "strip"] as const)("advances the calibrated %s handoff without clipping the commanded scan", kind => {
  const scan_mode = kind === "ring" ? "ellipse" : "linear";
  const schedule = scheduleVisit({ ...demoRig(), eyes: "stereo", previous: {}, bankFreeUs: 0, previousEndUs: 0,
    entryUs: 8_000, exitUs: 6_000, triggerDelayUs: 5_350, kinetics: { ringLeadUs: 3_000 },
    program: { kind, profile: { ...scan, scan_mode, scan_hz: 100, scan_amp: 0.1 }, autoTiming: true } });
  const input = { ...request, ...schedule };
  const normal = compileVisitMotion(input);
  const advanced = compileVisitMotion({ ...input, handoffAdvanceUs: 5_350 });
  const closeUs = schedule.markers[0].tOffsetUs + 10_000;
  expect(normal.handoff.tOffsetUs).toBe(closeUs);
  expect(advanced.handoff.tOffsetUs).toBe(closeUs - 5_350);
  expect(advanced.handoff.tOffsetUs).toBe(schedule.waveformUs - schedule.startUs + schedule.periodUs);
  expect(advanced.samples.some(sample => sample.tOffsetUs === closeUs)).toBe(true);
});

it("keeps an advanced handoff at least one millisecond into the last stereo marker", () => {
  const schedule = scheduleVisit({ ...demoRig(), eyes: "stereo", previous: {}, bankFreeUs: 0, previousEndUs: 0,
    triggerDelayUs: 5_350, program: { kind: "object", exposureUs: 10_000, rightExposureUs: 2_000 } });
  const { handoff } = compileVisitMotion({ ...request, ...schedule, handoffAdvanceUs: 5_350 });
  expect(handoff.tOffsetUs).toBe(schedule.markers[1].tOffsetUs + 1_000);
});

describe("finite scan steering limits", () => {
  const A2V = {
    L: ({ x, y }: Pos) => ({ x: x * 200, y: y * 100 }),
    R: ({ x, y }: Pos) => ({ x: x * 100, y: y * 100 }),
  };
  const field = steeringField({ width: 1000, height: 1000 }, { x: 500, y: 500 },
    { x: 1000, y: 1000 }, { L: { width: 20, height: 20 }, R: { width: 20, height: 20 } }, A2V, 20);

  it("keeps the scan bearing when it reaches a flat voltage boundary", () => {
    const point = clipToField(field, "L", { x: 0.14, y: 0.07 });
    expect(point.x).toBeCloseTo(0.1, 3);
    expect(point.y).toBeCloseTo(point.x / 2, 8);
    expect(inField(field, "L", point)).toBe(true);
  });

  it.each(["ellipse", "linear"] as const)("clips the %s scan independently in each eye at the original shutter time", scan_mode => {
    const closeUs = scan_mode === "ellipse" ? 9_000 : 23_000;
    const markers = [{ tOffsetUs: closeUs - 1_000, pulseUs: 1_000 }];
    const input = { ...request, A2V, field, voltageLimit: 20, distanceMm: null, shiftRad: 0,
      markers, aimAt: () => ({ x: 0.075, y: 0 }), profile: { ...scan, scan_mode, scan_amp: 5, scan_axis_deg: scan_mode === "linear" ? -90 : 0 } };
    const motion = compileVisitMotion(input);
    for (const sample of motion.samples) {
      expect(inField(field, "L", sample.angles.left)).toBe(true);
      expect(inField(field, "R", sample.angles.right)).toBe(true);
    }
    expect(motion.samples.some(sample => sample.angles.right.x > 0.12 && sample.angles.left.x < 0.1)).toBe(true);
    expect(motion.samples.some(sample => sample.tOffsetUs === closeUs)).toBe(true);
    const handoffUs = scan_mode === "linear" ? 26_000 : closeUs;
    const atHandoff = motion.samples.find(sample => sample.tOffsetUs === handoffUs)!;
    expect(motion.handoff).toMatchObject({ tOffsetUs: handoffUs, position: atHandoff.angles, left: atHandoff.left, right: atHandoff.right });
    expect(Math.abs(motion.handoff.velocity.left.x)).toBeLessThan(0.005);
    expect(Math.abs(motion.handoff.velocity.right.x)).toBeGreaterThan(5);
    expect(() => compileVisitMotion({ ...input, maxSlewVoltsPerMs: 0.01 })).toThrow(/slew limit/);
    expect(() => compileVisitMotion({ ...input, previous: { ...input.previous, left: { x: 21, y: 0 } } })).toThrow();
    expect(() => compileVisitMotion({ ...input, profile: null, aimAt: () => ({ x: 0.15, y: 0 }) })).toThrow(/voltage/);
  });
});

it("clips the incoming non-firing eye's brake during an object exposure", () => {
  const volts = ({ x, y }: Pos) => ({ x: x * 200, y: y * 200 });
  const A2V = { L: volts, R: volts };
  const field = steeringField({ width: 1000, height: 1000 }, { x: 500, y: 500 },
    { x: 1000, y: 1000 }, { L: { width: 20, height: 20 }, R: { width: 20, height: 20 } }, A2V, 20);
  const initial = { x: 0.099, y: 0 };
  const motion = compileVisitMotion({ ...request, A2V, field, voltageLimit: 20, eyes: "L", profile: null,
    previous: { left: volts(origin), right: volts(initial) },
    previousVelocity: { left: origin, right: { x: 8, y: 0 } },
    distanceMm: null, shiftRad: 0 });
  const endpoint = motion.samples.at(-1)!;
  expect(endpoint.right.x).toBeGreaterThan(volts(initial).x);
  expect(motion.samples.every(sample => inField(field, "R", sample.angles.right))).toBe(true);
  expect(motion.handoff.velocity.right).toEqual(origin);
});
