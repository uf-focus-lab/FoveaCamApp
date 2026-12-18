// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { it, expect } from "vitest";
import { makeMat } from "@lib/mat";
import { VisitLoop } from "@modules/multi-fovea/planner/loop";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { demoRig } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { steeringField } from "@modules/multi-fovea/planner/field";
import { RollingVergence } from "@modules/multi-fovea/planner/vergence";
import { matchStereo } from "@modules/multi-fovea/stereo-match";
import { WideCameraControls } from "@modules/multi-fovea/wide-controls";
import { matchWide } from "@modules/multi-fovea/wide-vergence-match";
import type { TargetExposure } from "@modules/multi-fovea/contract";
import type { Camera } from "core/Aravis";

it("matches a near stereo feature displaced in both eyes and rejects ambiguous repeated stripes", () => {
  const width = 1440, height = 192;
  function image(dx: number, dy: number, repeat: boolean) {
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const x = i % width + dx, y = Math.floor(i / width) + dy;
      const v = repeat ? 120 + 110 * Math.cos(x * Math.PI / 24) :
        120 + 48 * Math.sin(x / 10) + 60 * Math.cos(Math.floor(y / 13) * Math.floor(x / 11));
      data.fill(v, i * 4, i * 4 + 3);
    }
    return data.buffer;
  }
  expect(matchStereo({ width, height, left: image(0, 0, false), right: image(302, -8, false) }))
    .toMatchObject({ dx: 302, dy: -8 });
  const repeated = image(0, 0, true);
  expect(matchStereo({ width, height, left: repeated, right: repeated })).toBeNull();
});

it("measures the whole PWM point and holds on competing lights or an off-axis pair", () => {
  const width = 1440, height = 192;
  function image(x: number, y: number, radius: number, other = false) {
    const data = new Uint8Array(width * height * 4).fill(9);
    for (const center of other ? [x - 72, x + 72] : [x]) {
      for (const pulse of [-9, 9]) {
        for (let j = -radius; j <= radius; j++) for (let i = -radius; i <= radius; i++) {
          if (i * i + j * j > radius * radius) continue;
          const index = ((y + pulse + j) * width + center + pulse + i) * 4;
          data.fill(255, index, index + 4);
        }
      }
    }
    return data.buffer;
  }
  const right = image(237, 115, 6);
  const pair = { width, height, left: image(1212, 99, 5), right };
  const match = matchStereo(pair);
  expect(match?.dx).toBeCloseTo(975);
  expect(match?.dy).toBeCloseTo(-16);
  expect(matchStereo({ ...pair, left: image(1212, 99, 5, true), right: image(237, 115, 6, true) })).toBeNull();
  expect(matchStereo({ ...pair, left: image(1348, 155, 5), right: image(365, 160, 6) })).toBeNull();
});

it("matches wide strip texture with large vertical displacement and rejects a uniform vertical carrier", () => {
  const width = 720, height = 320, dx = 220, dy = -38;
  function image(cx: number, cy: number, texture: boolean) {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const u = x - cx, v = y - cy;
      const inside = Math.abs(u) < 59 && Math.abs(v) < 48;
      const code = Math.floor((u + 59) / 9) * 47 + Math.floor((v + 48) / 8) * 29;
      const value = 30 + 15 * Math.cos(x * Math.PI / 7) + (inside && texture ? 80 + 110 * (code % 11 < 5 ? 1 : 0) : 0);
      data.fill(value, 4 * (y * width + x), 4 * (y * width + x) + 3);
    }
    return data.buffer;
  }
  const left = image((width + dx) / 2, (height + dy) / 2, true);
  const right = image((width - dx) / 2, (height - dy) / 2, true);
  const match = matchStereo({ width, height, left, right, strip: true });
  expect(Math.abs((match?.dx ?? 0) - dx)).toBeLessThanOrEqual(2);
  expect(Math.abs((match?.dy ?? 0) - dy)).toBeLessThanOrEqual(2);
  const carrier = image(0, 0, false);
  expect(matchStereo({ width, height, left: carrier, right: carrier, strip: true })).toBeNull();
});

function stereoPreview(correction = { x: 0, y: 0 }, strip = false) {
  const roster = new TargetRoster();
  const a = { ...rigTargets()[strip ? 2 : 1], eyes: "stereo" as const };
  if (a.program.kind === "ring") a.program.profile.scan_amp = 0.006;
  roster.sync([{ ...a, eyes: "stereo", autoVergence: true, location: { kind: "fixed", angle: { x: 0, y: 0 } } }]);
  const translate = (x: number, y: number) => () => makeMat(Float64Array.of(1, 0, x, 0, 1, y, 0, 0, 1), [3, 3]);
  const lens = { x: 30000, y: 29500 };
  const controller = new RollingVergence(200, {
    focal: { L: lens, R: lens }, size: { width: 1440, height: 1080 },
    homography: { L: translate(correction.x, correction.y), R: translate(0, 0) },
  }, new VisitJournal({ source: "rolling" }), steeringField(
    { width: 1440, height: 1080 }, { x: 720, y: 540 }, { x: 3200, y: 3200 },
    { L: { width: 155, height: 116 }, R: { width: 154, height: 116 } }, demoRig().motion.A2V, 90,
  ));
  controller.sync(roster);
  const loop = new VisitLoop(roster, new TargetPredictor(), {
    ...demoRig(), vergenceDistance: (target, aim) => controller.distance(target, aim),
  });
  function expose() {
    const target = roster.get(a.id)!;
    const turn = loop.next(0, atUs => loop.predictor.observe(target, {
      atUs, generation: target.generation, status: "tracked", center: { x: 0.013, y: 0.026 },
    }));
    if (turn?.kind !== "planned") throw new Error(turn?.reason);
    const key = { id: a.id, revision: turn.target.revision, visit: turn.visit, run: 1, marker: 0 };
    controller.marker({ ...key, paired: true, eyes: ["L", "R"], endUs: turn.schedule.endUs }, turn);
    return { turn, key };
  }
  return { controller, expose, roster, a };
}

it("drops in-flight stereo corrections during manual aim and resumes on fresh pairs", () => {
  const { controller, expose, a } = stereoPreview();
  const match = { dx: 90, dy: 0, score: .99 };
  const pair = expose();
  controller.setManualTarget(a.id);
  const manual = expose();
  controller.setManualTarget();
  expect(controller.observe({ ...pair.key, match })).toBe(false);
  expect(controller.observe({ ...manual.key, match })).toBe(false);
  expect(controller.observe({ ...expose().key, match })).toBe(true);
});

it("starts at the target's manual depth and limits corrections using its own match and response settings", () => {
  const { controller, expose, roster, a } = stereoPreview();
  roster.sync([{ ...a, autoVergence: true, distanceMm: 20_000, vergence: {
    response: 0.25, minScore: 0.9, maxStepMrad: 0.5,
  } }]);
  controller.sync(roster);
  const start = expose();
  expect(start.turn.vergenceDistanceMm).toBe(20_000);
  controller.observe({ ...start.key, match: { dx: 90, dy: 0, score: 0.8 } });
  expect(expose().turn.vergenceDistanceMm).toBe(20_000);
  controller.observe({ ...expose().key, match: { dx: 90, dy: 0, score: 0.95 } });
  expect(expose().turn.vergenceDistanceMm).toBeCloseTo(200 / 0.0105);
  controller.observe({ ...expose().key, match: { dx: 30, dy: 0, score: 0.95 } });
  expect(expose().turn.vergenceDistanceMm).toBeCloseTo(200 / 0.01075);
});

it("updates only future visits from matched stereo feedback and drops results after an edit", () => {
  const { controller, expose, roster, a } = stereoPreview();
  const first = expose(), queued = expose();
  const result = { ...first.key, match: { dx: 90, dy: 0, score: 0.99 } };
  expect(controller.observe(result)).toBe(true);
  expect(controller.observe(result)).toBe(false);
  expect(queued.turn.vergenceDistanceMm).toBeNull();
  expect(controller.observe({ ...result, ...queued.key })).toBe(false);
  controller.marker({ ...queued.key, paired: true, eyes: ["L", "R"], endUs: queued.turn.schedule.endUs,
    scheduledTriggerUs: 0, pulseUs: 0 }, queued.turn);
  expect(controller.observe({ ...result, ...queued.key })).toBe(true);
  expect(controller.telemetry()[0].reason).toBe("Waiting for corrected exposure");
  const next = expose();
  expect(next.turn.vergenceDistanceMm).toBeCloseTo(200 / 0.0015);
  const sample = next.turn.motion.samples.find(p => p.tOffsetUs === next.turn.schedule.entryUs)!;
  expect(sample.left.x).toBeGreaterThan(sample.right.x);
  expect(controller.distance(next.turn.target, 0.23)).toBeNull();
  roster.sync([a]);
  controller.sync(roster);
  expect(controller.observe({ ...result, ...next.key })).toBe(false);
  expect(controller.telemetry()).toEqual([]);
});

it("keeps the ring target in vergence across a tracking offset edit and reacquires after reseeding", () => {
  const { controller, expose, roster, a } = stereoPreview();
  const roi = { x: 749, y: 609, width: 28, height: 28 };
  function aim(x: number) {
    roster.sync([{ ...a, autoVergence: true, location: {
      kind: "track", roi, aimOffset: { x, y: 0 }, maxAgeUs: 190_000, maxSpeedRadS: 0.5,
    } }]);
    controller.sync(roster);
    return roster.get(a.id)!;
  }
  aim(0);
  for (let i = 0; i < 17; i++) {
    const { key, turn } = expose();
    const dx = 958 - 30_000 * 200 / (turn.vergenceDistanceMm ?? Infinity);
    controller.observe({ ...key, match: { dx, dy: -7, score: 0.91 } });
  }
  const queued = expose();
  const distanceMm = queued.turn.vergenceDistanceMm;
  expect(distanceMm).toBeCloseTo(30_000 * 200 / 958, -1);
  const shifted = aim(-0.001);
  expect(controller.telemetry()[0]).toMatchObject({ status: "waiting", distanceMm });
  expect(controller.observe({ ...queued.key, match: null })).toBe(false);
  expect(expose().turn.vergenceDistanceMm).toBe(distanceMm);
  roster.reseed(a.id, shifted.revision, roi);
  controller.sync(roster);
  expect(expose().turn.vergenceDistanceMm).toBeNull();
});

it("confirms the Duo's near stereo match across visits despite a persistent vertical offset", () => {
  const { controller, expose } = stereoPreview({ x: -11.4, y: -4.7 });
  function observe(dx: number, dy: number) {
    const { key } = expose();
    controller.observe({ ...key, match: { dx, dy, score: 0.74 } });
    return controller.telemetry()[0];
  }
  expect(observe(940, -8).distanceMm).toBeNull();
  expect(observe(936, -12).distanceMm).toBeCloseTo(200 / 0.003);
  expect(observe(846, -12).distanceMm).toBeCloseTo(200 / 0.006);
  expect(observe(400, -12).status).toBe("hold");
  expect(observe(400, -85).reason).toBe("Vertical mismatch");
  expect(observe(400, -12).distanceMm).toBeCloseTo(200 / 0.006);
});

it("confirms a rig ring residual when angular alignment and depth agree across markers", () => {
  const { controller, expose } = stereoPreview();
  function observe(dx: number, dy: number) {
    controller.observe({ ...expose().key, match: { dx, dy, score: .9 } });
    return controller.telemetry()[0];
  }
  expect(observe(27.2, -47.5)).toMatchObject({ reason: "Confirming stereo match", distanceMm: null });
  expect(observe(-77.5, -45.3)).toMatchObject({ reason: "Disparity outside range", distanceMm: null });
  expect(observe(29.3, 42.1)).toMatchObject({ reason: "Confirming stereo match", distanceMm: null });
  expect(observe(27.2, -47.5)).toMatchObject({ reason: "Confirming stereo match", distanceMm: null });
  expect(observe(29.3, -42.1).distanceMm).toBeCloseTo(200 / (0.5 * 29.3 / 30_000));
});

it("confirms strip range with two compatible views and rejects the same residual on a ring", () => {
  const match = { dx: 440, dy: -76, score: .85 };
  const { controller, expose } = stereoPreview({ x: 0, y: 0 }, true);
  controller.observe({ ...expose().key, match });
  expect(controller.telemetry()[0]).toMatchObject({ distanceMm: null, reason: "Confirming stereo match" });
  controller.observe({ ...expose().key, match: { ...match, dy: -90 } });
  expect(controller.telemetry()[0]).toMatchObject({ distanceMm: null, reason: "Confirming stereo match" });
  controller.observe({ ...expose().key, match: { ...match, dy: -90 } });
  expect(controller.telemetry()[0]).toMatchObject({ distanceMm: expect.any(Number), status: "tracking" });
  const ring = stereoPreview();
  ring.controller.observe({ ...ring.expose().key, match });
  expect(ring.controller.telemetry()[0]).toMatchObject({ distanceMm: null, reason: "Vertical mismatch" });
});

it.each(["L", "R", "stereo"] as const)("corrects %s objects from synchronized wide matches", eyes => {
  const roster = new TargetRoster();
  const a = rigTargets()[0];
  roster.sync([{ ...a, eyes, autoVergence: true, location: { kind: "fixed", angle: { x: 0, y: 0 } } }]);
  const lens = { x: 30000, y: 30000 };
  const field = steeringField({ width: 1440, height: 1080 }, { x: 720, y: 540 }, { x: 3200, y: 3200 },
    { L: { width: 155, height: 116 }, R: { width: 155, height: 116 } }, demoRig().motion.A2V, 90);
  const identity = () => makeMat(Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1), [3, 3]);
  const vergence = new RollingVergence(200, { size: { width: 1440, height: 1080 },
    focal: { L: lens, R: lens }, homography: { L: identity, R: identity } },
    new VisitJournal({ source: "rolling" }), field);
  vergence.sync(roster);
  const loop = new VisitLoop(roster, new TargetPredictor(), demoRig());
  const turn = loop.next(0);
  if (turn?.kind !== "planned") throw new Error(turn?.reason);
  const cameras = turn.schedule.markers[0].cameras;
  const start = turn.schedule.startUs + turn.schedule.entryUs;
  const edges = Object.fromEntries(cameras.map(eye => [eye, { riseUs: start, fallUs: start + 1000 }]));
  function observe(markerVisit: number, delta: number, dx: number) {
    const key = { id: a.id, revision: turn.target.revision, visit: markerVisit, run: 1, marker: 0 };
    const exposure: TargetExposure = { ...key, eyes: [...cameras], paired: eyes === "stereo",
      scheduledTriggerUs: start, pulseUs: 1000, endUs: start + 1000 + markerVisit * 4_000 };
    vergence.marker(exposure, turn, { ...key, kind: "marker", triggerUs: start, triggerEndUs: start + 1000,
      status: 0, edges, pose: [], atUs: start, frameId: markerVisit }, 0, true);
    expect(exposure.wideVergence).toBeDefined();
    const matches = { L: { dx, dy: 0, score: .97 }, R: { dx: -dx, dy: 0, score: .97 } };
    expect(vergence.observe({ ...key, match: null, wide: { atUs: exposure.wideVergence!.atUs + delta, matches } })).toBe(true);
    return vergence.telemetry()[0];
  }
  expect(observe(1, 22_000, 4)).toMatchObject({ status: "hold", distanceMm: null });
  const first = observe(2, 0, 4);
  if (eyes !== "stereo") {
    expect(first).toMatchObject({ status: "hold", reason: "Confirming wide match" });
    expect(observe(3, -4000, 4)).toMatchObject({ status: "hold", distanceMm: null });
    expect(observe(4, 22_000, 4)).toMatchObject({ status: "hold", distanceMm: null });
    expect(observe(5, 0, 4).distanceMm).toBeCloseTo(200 / 0.0025);
  } else {
    expect(first.distanceMm).toBeCloseTo(200 / 0.0025);
  }
});

it.each([
  { seed: null, dx: [49, -55] },
  { seed: 3500, dx: [-40, 35] },
])("confirms the measured desk residuals from a seed of $seed mm", ({ seed, dx }) => {
  const roster = new TargetRoster();
  const a = rigTargets(10_000)[0];
  roster.sync([{ ...a, distanceMm: seed, autoVergence: true, location: { kind: "fixed", angle: { x: 0, y: 0 } } }]);
  const lens = { x: 30000, y: 30000 };
  const wide = { x: 3198.658, y: 3165.109 };
  const rig = demoRig();
  const field = steeringField({ width: 1440, height: 1080 }, { x: 720, y: 540 }, wide,
    { L: { width: 150, height: 110 }, R: { width: 150, height: 110 } }, rig.motion.A2V, 90);
  const identity = () => makeMat(Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1), [3, 3]);
  const vergence = new RollingVergence(200, { size: { width: 1440, height: 1080 },
    focal: { L: lens, R: lens }, homography: { L: identity, R: identity } },
    new VisitJournal({ source: "rolling" }), field);
  vergence.sync(roster);
  const loop = new VisitLoop(roster, new TargetPredictor(), {
    ...rig, vergenceDistance: (target, aim) => vergence.distance(target, aim),
  });
  const turn = loop.next(0);
  if (turn?.kind !== "planned") throw new Error(turn?.reason);
  const start = turn.schedule.startUs + turn.schedule.entryUs;
  const edges = { L: { riseUs: start, fallUs: start + 1000 }, R: { riseUs: start, fallUs: start + 1000 } };
  function observe(visit: number, dy: number, rightDx = dx[1]) {
    const key = { id: a.id, revision: turn.target.revision, run: 1, visit, marker: 0 };
    const exposure: TargetExposure = { ...key, eyes: ["L", "R"], paired: true,
      scheduledTriggerUs: start, pulseUs: 1000, endUs: start + 1000 + visit * 60_000 };
    vergence.marker(exposure, turn, { ...key, kind: "marker", triggerUs: start, triggerEndUs: start + 1000,
      status: 0, edges, pose: [], atUs: start, frameId: visit }, 0, true);
    const matches = { L: { dx: dx[0], dy, score: .92 }, R: { dx: rightDx, dy: -2, score: .94 } };
    vergence.observe({ ...key, match: null, wide: { atUs: exposure.wideVergence!.atUs, matches } });
    return vergence.telemetry()[0];
  }
  expect(observe(1, -7, 0)).toMatchObject({ reason: "Wide matches disagree", distanceMm: seed });
  expect(observe(2, -7)).toMatchObject({ reason: "Confirming wide match", distanceMm: seed });
  expect(observe(3, -8)).toMatchObject({ reason: "Confirming wide match", distanceMm: seed });
  const disparity = 200 / (seed ?? Infinity) + (seed ? -0.003 : 0.003);
  expect(observe(4, -7).distanceMm).toBeCloseTo(200 / disparity);
});

it("rectifies and matches each eye against the same wide crop", () => {
  const width = 140, height = 100;
  function image(shift: number) {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const u = x + shift;
      const pixel = 120 + 40 * Math.sin(u / 4) + 70 * Math.cos(Math.floor(y / 6) * Math.floor(u / 7));
      const index = 4 * (y * width + x);
      data.fill(pixel, index, index + 4);
    }
    return { data: data.buffer, shape: [height, width] as [number, number], channels: 4 };
  }
  const center = { x: width / 2, y: height / 2 };
  const geometry = { center, scale: { x: 1, y: 1 }, inverseHomography: [1,0,0,0,1,0,0,0,1], toe: 0 };
  const matches = matchWide({ crop: { center, atUs: 1, eyes: { L: geometry, R: geometry } },
    wide: image(0), eyes: { L: image(-8), R: image(10) } });
  expect(matches.L?.dx).toBe(8);
  expect(Math.abs(matches.L!.dy)).toBeLessThanOrEqual(1);
  expect(matches.R?.dx).toBe(-10);
  expect(Math.abs(matches.R!.dy)).toBeLessThanOrEqual(1);
});

it("reads back wide camera limits, quantization and restores session overrides with their auto modes", () => {
  let gain = 1;
  const camera = {
    frame_rate_enable: false, frame_rate: 30, frame_rate_range: { min: 2, max: 80 },
    exposure: 1000, exposure_auto: "Continuous", exposure_auto_available: true,
    get exposure_range() { return { min: 5, max: 1e6 / this.frame_rate }; },
    gain_auto: "Continuous", gain_auto_available: true, gain_range: { min: 0, max: 14 },
    get gain() { return gain; }, set gain(v: number) { gain = Math.round(v * 10) / 10; },
  };
  const controls = new WideCameraControls(camera as unknown as Camera);
  expect(controls.set("fps", 50).ok).toBe(true);
  expect(controls.snapshot().exposureUs?.max).toBe(20_000);
  expect(controls.set("exposureUs", 22_000).ok).toBe(false);
  expect(controls.set("gainDb", 8.32).ok).toBe(true);
  expect(controls.snapshot().gainDb?.value).toBe(8.3);
  expect(camera.gain_auto).toBe("Off");
  controls.restore();
  expect(camera).toMatchObject({ frame_rate_enable: false, frame_rate: 30, gain: 1, gain_auto: "Continuous" });
});
