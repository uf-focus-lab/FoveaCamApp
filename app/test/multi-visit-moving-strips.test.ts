// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { expect, it } from "vitest";
import { capturedStripScene, fixedTwentyHertzScene, movingStripRig, syntheticStripScene } from "./helpers/moving-strip-scenes";
import { simulateStripReplay, stripMetrics } from "./helpers/moving-strip-replay";

// The default compact fixture retains relative wide timing and tracker centers
// from the recording, plus the native strip detector's angles on its wide frames.
// FOVEA_STRIP_TRACE can substitute the original visits journal, whose legacy
// scan-axis settings serve as a proxy when raw native angles are unavailable.
const trace = process.env.FOVEA_STRIP_TRACE;
const uploadUs = (n: { visit: number; motion: { samples: unknown[] } }) => 2_000 + 4 * n.motion.samples.length + (n.visit % 7) * 150;

it.each(["straight", "rotation", "reversal", "fast"] as const)("tracks the wide-only 3D %s scene", async mode => {
  const scene = syntheticStripScene(mode);
  const replay = await simulateStripReplay(scene, uploadUs);
  const metrics = stripMetrics(scene, replay.accepted);
  console.log(mode, metrics, replay.failures);
  for (const target of Object.values(metrics)) {
    expect(target.visits).toBeGreaterThanOrEqual(22);
    expect(target.maxGapMs).toBeLessThanOrEqual(160);
    expect(Math.max(...target.boundaryMs)).toBeLessThanOrEqual(220);
    if (mode === "rotation") expect(target.axisTravelDeg).toBeGreaterThan(180);
  }
  if (mode === "rotation") {
    const errors = replay.accepted.map(({ target, schedule }) => {
      const marker = schedule.markers[0];
      const truth = scene.trueAxisDeg(target.id, schedule.startUs + marker.tOffsetUs + marker.pulseUs / 2);
      const error = schedule.profile!.scan_axis_deg - truth;
      return Math.abs(error - 180 * Math.round(error / 180));
    }).sort((a, b) => a - b);
    const p95 = errors[Math.floor(errors.length * .95)];
    console.log("Rotation midpoint p95 error (deg)", p95);
    expect(p95).toBeLessThan(2);
  }
  expect(replay.failures["Simulated missed upload deadline"] ?? 0).toBe(0);
});

it("replays the captured two-strip wide observations through the production planner", async () => {
  const scene = capturedStripScene(trace);
  const replay = await simulateStripReplay(scene, uploadUs);
  const metrics = stripMetrics(scene, replay.accepted);
  console.log("recorded two-strip scene", metrics, replay.failures);
  for (const target of Object.values(metrics)) {
    expect(target.visitsPerSecond).toBeGreaterThan(10);
    expect(target.maxGapMs).toBeLessThanOrEqual(160);
    expect(Math.max(...target.boundaryMs)).toBeLessThanOrEqual(220);
  }
}, 30_000);

it("sustains the closely spaced fixed stereo 20 Hz tour with a measured upload envelope", async () => {
  const scene = fixedTwentyHertzScene();
  const rig = movingStripRig();
  for (const eye of ["L", "R"] as const) {
    rig.cameras[eye] = { ...rig.cameras[eye], overlap: true, readoutUs: 8_250, guardUs: 4_500, timedUs: 10_000 };
  }
  const profile = { ...rig, uploadPreparationUs: ({ id }: { id: string }) => id === "B" ? 8_000 : 6_000 };
  const replay = await simulateStripReplay(scene,
    turn => turn.target.id === "B" ? 5_500 + (turn.visit % 7) * 220 : 2_250 + (turn.visit % 7) * 120,
    profile);
  const metrics = stripMetrics(scene, replay.accepted);
  console.log("fixed stereo 20 Hz reference", metrics, replay.failures);
  for (const target of Object.values(metrics)) {
    expect(target.visitsPerSecond).toBeGreaterThanOrEqual(19.8);
    expect(target.maxGapMs).toBeLessThanOrEqual(50);
  }
  expect(replay.failures).toEqual({});
});

it("detects missed uploads when bursts exceed the available calibrated splice runway", async () => {
  const scene = fixedTwentyHertzScene();
  const calibrated = movingStripRig(8_000);
  for (const eye of ["L", "R"] as const)
    calibrated.cameras[eye] = { ...calibrated.cameras[eye], overlap: true, readoutUs: 8_250, guardUs: 4_500, timedUs: 10_000 };
  const replay = await simulateStripReplay(scene,
    turn => turn.target.id === "B" && turn.visit % 7 === 0 ? 18_000 : 4_000,
    calibrated);
  expect(replay.failures["Simulated missed upload deadline"]).toBeGreaterThan(0);
});
