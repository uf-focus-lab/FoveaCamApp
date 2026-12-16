// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { expect, it } from "vitest";
import type { CameraLease } from "@orchestrator/registry";
import { amplitudeAtHigherRate, AutoSelector } from "@modules/multi-fovea/auto-selector";
import { inField, reach, steeringField } from "@modules/multi-fovea/planner/field";
import { VisitLoop } from "@modules/multi-fovea/planner/loop";
import { TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { calibratedMirrorTiming, calibratedRig, minimumTrackAgeMs, suggestedTrackAgeUs } from "@modules/multi-fovea/planner/rig";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { compileRigProof, joinRigFrames } from "./helpers/multi-rig-proof";
import { rollingScanDefaults, scanAmplitudeLimit } from "@modules/multi-fovea/planner/scan-limit";
import { widePoint } from "@modules/multi-fovea/rolling-view";
import { earliestTrigger } from "@modules/multi-fovea/planner/schedule";
import { demoRig } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster, type TargetDefinition } from "@modules/multi-fovea/planner/targets";
import { compileStaticTour } from "@modules/multi-fovea/planner/tour";

it("keeps the calibrated proof inside the measured non-overlap budget across the seam", () => {
  const { motion, cameras } = demoRig();
  const limits = { ...cameras.L, maxFps: 200, overlap: false, readoutUs: 12_000, guardUs: 2_000 };
  const { tour } = compileRigProof(motion.A2V, 200, { L: limits, R: limits });
  expect(tour.spec.periodUs % 20_000).toBe(0);
  expect(tour.spec.markers).toMatchObject([
    { cameras: ["L", "R"], pulseUs: 2_000 },
    { cameras: ["L"], pulseUs: 20_000 },
    { cameras: ["R"], pulseUs: 20_000 },
  ]);
  const [ring, strip] = tour.visits.slice(1).map(v => v.schedule);
  expect(ring.phaseWaitUs).toBe(0);
  expect(strip.waveformUs % strip.periodUs).toBe(0);
  for (const eye of ["L", "R"] as const) {
    const [first, second] = tour.spec.markers.filter(m => Array.isArray(m.cameras) && m.cameras.includes(eye));
    const ready = (m: typeof first, pulseUs: number) =>
      earliestTrigger({ triggerUs: m.tOffsetUs, endUs: m.tOffsetUs + m.pulseUs }, pulseUs, limits);
    expect(second.tOffsetUs).toBeGreaterThanOrEqual(ready(first, second.pulseUs));
    expect(tour.spec.periodUs + first.tOffsetUs).toBeGreaterThanOrEqual(ready(second, first.pulseUs));
  }
});

it("matches the measured Blackfly S timestamps at the trailing edge across variable pulses", () => {
  const triggers = [
    { eye: "L", marker: 0, cycle: 0, atNs: 0n, pulseUs: 2_000 },
    { eye: "R", marker: 0, cycle: 0, atNs: 0n, pulseUs: 2_000 },
    { eye: "L", marker: 1, cycle: 0, atNs: 26_016_000n, pulseUs: 20_000 },
  ] as const;
  const frames = [
    { eye: "R", atNs: 1_954_939n },
    { eye: "L", atNs: 45_977_378n },
    { eye: "L", atNs: 1_957_002n },
  ] as const;
  const matches = joinRigFrames([...triggers], [...frames], 500);
  expect(matches.map(m => [m.association?.marker, m.association?.residualUs])).toEqual([
    [0, -45.061], [1, -38.622], [0, -42.998],
  ]);
});

it("primes both long previews with short Timed frames before changing either trigger", async () => {
  const { primeVisitCameras } = await import("@modules/multi-fovea/planner/rig-cameras");
  const preview = (exposure_auto: string) => {
    let exposure = 33_031;
    return {
      camera: {
        exposure_auto, frame_rate_enable: true, gain: 32, pixel_format: "BayerRG12p",
        getExposureMode: () => "Timed",
        get exposure() { return exposure; },
        set exposure(us: number) {
          expect(this.exposure_auto).toBe("Off");
          expect(this.frame_rate_enable).toBe(true);
          expect(us).toBe(1_000);
          exposure = 998;
        },
      },
      async reconfigure(fn: () => void) { fn(); },
    } as unknown as CameraLease;
  };
  const L = preview("Off"), R = preview("Continuous");
  const pending = primeVisitCameras({ L, R }, new AbortController().signal);
  await pending;
  for (const { camera } of [L, R]) expect(camera).toMatchObject({
    exposure: 998, frame_rate_enable: true, gain: 32, pixel_format: "BayerRG12p",
  });
});

function fakeVisitCamera(serial: string, height: number, refuseOverlap = false) {
  const features: Record<string, string> = {
    TriggerSelector: "AcquisitionStart", LineSelector: "Line0", TriggerActivation: "RisingEdge",
    TriggerOverlap: "Off", ExposureMode: "Timed", LineMode: "Input", LineSource: "Off",
  };
  let frameStart = false;
  let pendingOverlap: string | undefined;
  let inverted = false;
  let rejectTimed = false;
  const camera = {
    serial, model: "Blackfly S BFS-U3-16S2C", pixel_format: "BayerRG12p",
    trigger_source: "Software", gain: 2, gain_auto: "Continuous", exposure: 33_031, exposure_auto: "Off",
    frame_rate: 123.22, frame_rate_enable: true, frame_rate_range: { min: 5, max: 162.89 },
    exposure_range: { min: 10, max: 50_000 },
    getFeature(key: string) {
      if (key === "TriggerMode") return features.TriggerSelector === "FrameStart" && frameStart ? "On" : "Off";
      return features[key];
    },
    setFeature(key: string, value: string) {
      if (key === "TriggerOverlap") {
        if (features.ExposureMode === "TriggerWidth") throw new Error("Overlap is locked");
        if (refuseOverlap && value === "ReadOut") return;
        if (frameStart && value === "Off") {
          pendingOverlap = value;
          return;
        }
      }
      features[key] = value;
    },
    getFeatureInt(key: string) { return key === "Width" ? 1440 : key === "Height" ? height : 0; },
    getFeatureBool: () => inverted,
    setFeatureBool(_name: string, value: boolean) { inverted = value; },
    getExposureMode: () => features.ExposureMode,
    setExposureMode(value: string) {
      if (rejectTimed && value === "Timed") return false;
      features.ExposureMode = value;
      return true;
    },
    setTrigger(source: string) { this.trigger_source = source; frameStart = true; },
    clearTriggers() {
      frameStart = false;
      if (pendingOverlap !== undefined) features.TriggerOverlap = pendingOverlap;
      pendingOverlap = undefined;
    },
  } as unknown as import("core/Aravis").Camera;
  const lease: CameraLease = { camera, async reconfigure(fn) { await fn(); }, release() {} };
  return { features, camera, lease, setFrameStart: (on: boolean) => { frameStart = on; },
    refuseTimed: () => { rejectTimed = true; } };
}

it.each([
  { serial: "24044020", height: 1080, refuseOverlap: false, readoutUs: 8_250, guardUs: 750 },
  { serial: "24044020", height: 1080, refuseOverlap: true, readoutUs: 12_000, guardUs: 2_000 },
  { serial: "24155467", height: 720, refuseOverlap: false, readoutUs: 12_000, guardUs: 2_000 },
  { serial: "unmeasured", height: 1080, refuseOverlap: false, readoutUs: 12_000, guardUs: 2_000 },
])("arms and restores FrameStart for $serial at $height px (overlap refused: $refuseOverlap)", async ({ serial, height, refuseOverlap, readoutUs, guardUs }) => {
  const { armVisitCamera, restoreVisitCamera, snapshotVisitCamera } =
    await import("@modules/multi-fovea/planner/rig-cameras");
  const { camera, features, setFrameStart, lease } = fakeVisitCamera(serial, height, refuseOverlap);
  const old = snapshotVisitCamera(camera);
  expect(features.TriggerSelector).toBe("AcquisitionStart");
  setFrameStart(true);
  expect(() => snapshotVisitCamera(camera)).toThrow("FrameStart trigger in use");
  expect(features.TriggerSelector).toBe("AcquisitionStart");
  setFrameStart(false);
  camera.exposure = 998;
  const armed = await armVisitCamera(lease);
  expect(features).toMatchObject({ TriggerSelector: "FrameStart", ExposureMode: "TriggerWidth" });
  expect(armed.budget).toMatchObject({ readoutUs, guardUs, overlap: false });
  expect(armed.timedSupported).toBe(readoutUs === 8_250);
  expect(armed.overlap).toBe(readoutUs === 8_250 ? "ReadOut" : "Off");
  restoreVisitCamera(camera, old);
  expect(snapshotVisitCamera(camera)).toEqual(old);
});

it("rearms a calibrated pair for equal 10 ms exposures and restores width triggering after refusal or a later edit", async () => {
  const { armVisitCamera, rearmVisitCameras } = await import("@modules/multi-fovea/planner/rig-cameras");
  const L = fakeVisitCamera("24044020", 1080), R = fakeVisitCamera("24155467", 1080);
  const leases = { L: L.lease, R: R.lease };
  await Promise.all([armVisitCamera(leases.L), armVisitCamera(leases.R)]);
  await expect(rearmVisitCameras(leases, 8_000)).rejects.toThrow("10 ms pulse");
  const timed = { readoutUs: 8_250, guardUs: 4_500, overlap: true, timedUs: 10_000 };
  expect(await rearmVisitCameras(leases, 10_000)).toMatchObject({ L: timed, R: timed });
  expect(L.features).toMatchObject({ ExposureMode: "Timed", TriggerOverlap: "ReadOut", TriggerActivation: "RisingEdge" });
  expect(earliestTrigger({ triggerUs: 0, endUs: 10_000 }, 10_000, { ...timed, minPulseUs: 4, maxPulseUs: 50_000, maxFps: 160 })).toBe(14_500);
  const variable = { readoutUs: 8_250, guardUs: 750, overlap: false, timedUs: undefined };
  expect(await rearmVisitCameras(leases)).toMatchObject({ L: variable, R: variable });
  R.refuseTimed();
  await expect(rearmVisitCameras(leases, 10_000)).rejects.toThrow("camera refused");
  for (const { camera, features } of [L, R]) {
    expect(features).toMatchObject({ ExposureMode: "TriggerWidth", TriggerOverlap: "ReadOut", TriggerActivation: "LevelHigh" });
    expect(camera.exposure).toBe(1_000);
  }
});

it("selects the measured delay and modeled ring lead for the calibrated rig and filter", () => {
  const timing = calibratedMirrorTiming("19160280", 120, "24044020", "24155467");
  expect(timing).toEqual({ triggerDelayUs: 5350, responseDelayUs: 5350, kinetics: { ringLeadUs: 3000 } });
  expect(calibratedMirrorTiming("19160281", 120, "24044020", "24155467")).toBeUndefined();
  expect(calibratedMirrorTiming("19160280", 240, "24044020", "24155467")).toBeUndefined();
  expect(calibratedMirrorTiming("19160280", 120, "24155467", "24044020")).toBeUndefined();
  const [object, ring] = rigTargets();
  expect(minimumTrackAgeMs(ring.program, timing)).toBe(75);
  expect(minimumTrackAgeMs(ring.program)).toBe(78);
  expect(minimumTrackAgeMs(object.program, timing)).toBe(59);
});

it("allows a tracked strip to slow from 10 to 5 Hz with room for a wide frame and the phase grid", () => {
  const strip = rigTargets()[2];
  if (strip.program.kind !== "strip") throw new Error("Expected strip scan");
  const timing = { triggerDelayUs: 5_350, responseDelayUs: 5_350 };
  strip.program.profile.scan_hz = 10;
  expect(minimumTrackAgeMs(strip.program, timing)).toBeLessThanOrEqual(156);
  strip.program.profile.scan_hz = 5;
  expect(minimumTrackAgeMs(strip.program, timing)).toBe(244);
  expect(suggestedTrackAgeUs(strip, timing, 30)).toBe(478_000);
  strip.program.profile.scan_hz = 200;
  expect(suggestedTrackAgeUs(strip, timing, 30)).toBe(150_000);
});

it("limits a 10 to 200 Hz manual scan edit to safe slew and preserves object exposure", () => {
  const { cameras } = demoRig();
  // Use the steering gain implied by the calibrated stereo default of 0.84° at 7.16 Hz.
  const a2v = ({ x, y }: { x: number; y: number }) => ({ x: 2_050 * x, y: 2_050 * y });
  const rig = calibratedRig({ L: a2v, R: a2v }, 200, cameras);
  const roster = new TargetRoster();
  const targets = rigTargets();
  for (const target of targets) {
    const { program, location, eyes, distanceMm } = target;
    if (program.kind !== "object" && location.kind === "fixed") {
      const profile = program.profile;
      Object.assign(profile, { scan_hz: 10, scan_amp: 0.84 });
      const bound = scanAmplitudeLimit({ center: location.angle, eyes, distanceMm, profile }, rig.motion).limit;
      profile.scan_amp = amplitudeAtHigherRate(profile, 200, bound);
      profile.scan_hz = 200;
      expect(profile.scan_amp).toBeGreaterThanOrEqual(0.01);
    }
    roster.add(target);
  }
  const tour = compileStaticTour(roster, rig);
  expect(tour.spec.markers.map(m => m.pulseUs)).toEqual([2_000, 5_000, 5_000]);
  expect(Math.max(...tour.visits.map(visit => visit.motion.peakSlewVoltsPerMs))).toBeLessThanOrEqual(rig.motion.maxSlewVoltsPerMs);
});

it("runs the 80% auto sweep at 50 Hz and keeps scans executable near the steering edge", () => {
  // Rounded cubic fits from the archived 81-pose calibration of each Duo eye.
  const coefficients = {
    L: [
      [4922.4, 41.18, -478.27, 4.73, 24.71, -21.89, 302.24, 916.94, 2.20, -0.54],
      [13.14, -282.10, -270.77, 7371.96, 2.62, -383.69, 34.22, -9.75, 1028.95, 0.88],
    ],
    R: [
      [5003.24, 52.82, -490.04, 48.10, -32.91, -14.83, -322.10, 935.37, 1.84, -0.15],
      [11.19, -297.96, 13.22, 7551.78, -8.45, 412.93, -31.05, -1.50, 1056.50, -0.98],
    ],
  };
  const fit = (eye: "L" | "R") => ({ x, y }: { x: number; y: number }) => {
    const features = [x ** 3, x ** 2 * y, x * y ** 2, y ** 3, x ** 2, x * y, y ** 2, x, y, 1];
    const [vx, vy] = coefficients[eye].map(row => row.reduce((sum, n, i) => sum + n * features[i], 0));
    return { x: vx, y: vy };
  };
  const A2V = { L: fit("L"), R: fit("R") };
  const frame = { width: 1440, height: 1080 };
  const field = steeringField(frame, { x: 721.52, y: 541.11 }, { x: 3198.66, y: 3165.11 },
    { L: { width: 154.69, height: 116.01 }, R: { width: 154.15, height: 115.61 } }, A2V, 170);
  const camera = { ...demoRig().cameras.L, maxFps: 162, readoutUs: 12_000, overlap: false, guardUs: 2_000 };
  const timing = calibratedMirrorTiming("19160280", 120, "24044020", "24155467");
  const rig = { ...calibratedRig(A2V, 200, { L: camera, R: camera }, 170, timing), ...timing,
    field, directHandoff: true, preparationUs: 20_000 };
  const defaults = rollingScanDefaults(field, rig.motion);

  function visits(hz: number, angle?: number, edit?: "limit" | "5x") {
    const at = (theta: number) => {
      const radius = 0.99 * reach(field, "stereo", theta);
      return { x: radius * Math.cos(theta), y: radius * Math.sin(theta) };
    };
    const nearEdge = angle !== undefined;
    const ring = nearEdge ? at(angle) : { x: 0, y: 0 };
    const strip = nearEdge ? at(angle + 0.2) : { x: 0.04, y: 0 };
    const targets: TargetDefinition[] = [];
    new AutoSelector().update(targets, [
      { id: 1, kind: "ring", ...widePoint(ring, field), angleDeg: 0 },
      { id: 2, kind: "strip", ...widePoint(strip, field), angleDeg: 0 },
    ], { frame, field, tracks: [], defaults, baseHz: hz, stereo: true, reseed() {} });
    const roster = new TargetRoster();
    roster.sync(targets.map((target, i) => {
      const center = i ? strip : ring;
      const { program } = target;
      if (edit && program.kind !== "object") {
        const range = scanAmplitudeLimit({ ...target, center, profile: program.profile }, rig.motion, field);
        if (edit === "5x") Object.assign(program.profile, range.fiveFov);
        else program.profile.scan_amp = range.limit;
      }
      return { ...target, location: { kind: "fixed", angle: center } };
    }));
    const loop = new VisitLoop(roster, new TargetPredictor(), rig);
    expect(targets).toHaveLength(2);
    return Array.from({ length: 4 }, () => {
      const turn = loop.next(0);
      if (turn?.kind !== "planned") throw new Error(turn?.reason ?? "Missing scan");
      expect(turn.motion.peakSlewVoltsPerMs).toBeLessThanOrEqual(8);
      expect(turn.motion.samples.length).toBeLessThanOrEqual(rig.motion.maxSamples);
      expect(turn.motion.samples.every(s => inField(field, "L", s.angles.left) && inField(field, "R", s.angles.right))).toBe(true);
      return turn;
    });
  }

  for (const { schedule, motion } of visits(50)) {
    expect(schedule.profile).toMatchObject({ scan_hz: 50, scan_amp: 0.84 });
    const scan = motion.samples.filter(s => s.tOffsetUs >= schedule.entryUs && s.tOffsetUs <= schedule.endUs - schedule.startUs - schedule.exitUs);
    const y = scan.map(s => Math.tan(s.angles.right.y) * field.focal.y);
    expect((Math.max(...y) - Math.min(...y)) / field.footprint.R.height).toBeCloseTo(0.8, 2);
  }
  for (const { schedule } of visits(50, undefined, "limit")) {
    expect(schedule.profile!.scan_amp).toBeGreaterThan(schedule.profile!.scan_mode === "ellipse" ? 1.2 : 3.5);
  }
  for (const { schedule } of visits(50, undefined, "5x")) {
    const profile = schedule.profile!;
    const vertical = 2 * Math.atan(field.footprint.R.height / (2 * field.focal.y)) * 180 / Math.PI;
    expect(2 * profile.scan_amp / vertical).toBeCloseTo(5, 1);
    expect(profile.scan_hz).toBeLessThan(50);
  }
  for (const { schedule } of visits(10, undefined, "5x")) {
    expect(schedule.profile).toMatchObject({ scan_hz: 10, scan_amp: 5.24 });
  }
  const edge = visits(50, 10 * Math.PI / 48);
  expect(edge[0].schedule.profile).toMatchObject({ scan_hz: 50, scan_amp: 0.64 });
  expect(visits(200, 10 * Math.PI / 48)[0].schedule.profile).toMatchObject({ scan_hz: 200, scan_amp: 0.16 });
});
