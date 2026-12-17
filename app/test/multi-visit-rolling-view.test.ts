// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { inField, steeringField } from "@modules/multi-fovea/planner/field";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { eyeTrace } from "@modules/multi-fovea/loop-view";
import { LoopMonitor, mirrorPaths, throughExposure } from "@modules/multi-fovea/planner/paths";
import { demoRig, runSimulation } from "@modules/multi-fovea/planner/simulation";
import { targetConnector, aimRange, monoEye, foveaBox, badgePositions, targetBadges, calloutPosition, centerOf, cropWide, fixedAim, seedBox, trackAim, widePoint } from "@modules/multi-fovea/rolling-view";

const frame = { width: 1440, height: 1080 };
const region = steeringField(frame, { x: 721.5, y: 541.1 }, { x: 3199, y: 3165 },
  { L: { width: 155, height: 116 }, R: { width: 154, height: 115 } },
  { L: p => ({ x: p.x * 1000, y: p.y * 1050 }), R: p => ({ x: p.x * 1100, y: p.y * 1080 }) }, 170);

it("balances new mono visits and keeps the chosen eye until only the other can reach", () => {
  const roster = rigTargets();
  const [target, left, right] = roster;
  right.enabled = false;
  expect(monoEye(target, roster, region)).toBe("R");
  Object.assign(target, { autoEye: true, eyes: "R" });
  left.enabled = false;
  expect(monoEye(target, roster, region)).toBe("R");
  target.location = { kind: "fixed", angle: { x: 0.165, y: 0 } };
  expect(monoEye(target, roster, region)).toBe("L");
});

it("keeps the projected aim aligned with the offset patch across the shared steering region", () => {
  const aim = trackAim(region.center, { x: 0.002, y: -0.003 }, region);
  const point = widePoint(aim, region);
  const fixed = (p: typeof point) => fixedAim(p, { x: 0, y: 0 }, region);
  expect(fixed(point).x).toBeCloseTo(aim.x, 8);
  expect(fixed(point).y).toBeCloseTo(aim.y, 8);
  const edge = fixed({ x: 0, y: 0 });
  expect(inField(region, "stereo", edge)).toBe(true);
  expect(edge.x).toBeLessThan(-0.15);
  const far = { x: 1200, y: 540 };
  expect(widePoint(fixed(far), region).x).toBeCloseTo(far.x);
  expect(fixedAim({ x: 1440, y: 541.1 }, { x: 0, y: 0 }, region, "L").x).toBeCloseTo(0.17, 3);
});

it("uses the shared steering boundary for both dragging and numeric aim", () => {
  const range = aimRange(region, "stereo", { x: 0, y: 0 }, "x");
  const point = fixedAim({ x: frame.width, y: region.center.y }, { x: 0, y: 0 }, region);
  expect(range.max).toBeCloseTo(170_000 / 1100, 0);
  expect(Math.abs(range.max - 1000 * point.x)).toBeLessThan(0.11);
});

it("clips auto-eye placement to the union of the interpolated eye boundaries", () => {
  const crossed = { ...region, radii: { L: [0.03, 0.01, 0.01, 0.01], R: [0.01, 0.03, 0.01, 0.01] } };
  const offset = { x: 0, y: 0 };
  const point = widePoint({ x: 0.04, y: 0.04 }, crossed);
  const aim = fixedAim(point, offset, crossed, "either");
  expect(aim.x).toBeCloseTo(0.0075, 9);
  expect(aim.y).toBeCloseTo(0.0075, 9);
  expect(aimRange(crossed, "either", aim, "x").max).toBeCloseTo(aim.x * 1000, 0);
});

it("projects the static eye footprint without moving an edge aim inward", () => {
  const p = { x: 998.125, y: 1050.75 };
  expect(foveaBox(p, region, "L")).toMatchObject(region.footprint.L);
  expect(foveaBox(p, region, "stereo")).toMatchObject(region.footprint.R);
  expect(centerOf(foveaBox(p, region, "R"))).toEqual(p);
});

it("preserves patch size on clicks near the frame edge and supports reverse drags", () => {
  const size = { width: 64, height: 64 };
  const corner = { x: 1, y: 1079 };
  expect(seedBox(corner, corner, size, frame)).toEqual({ x: 0, y: 1016, ...size });
  expect(seedBox({ x: 747, y: 590 }, { x: 684, y: 510 }, size, frame))
    .toEqual({ x: 684, y: 510, width: 63, height: 80 });
});

it("samples the target thumbnail from its original wide frame coordinates", () => {
  const view = { x: 688, y: 508, width: 64, height: 64 };
  const source = Object.assign(new Uint8Array(1080 * 1440 * 4), { shape: [1080, 1440], channels: 4 });
  source.set([41, 42, 43, 44], ((view.y + 2) * frame.width + view.x + 3) * 4);
  const pixels = cropWide(source, view);
  expect(pixels.shape).toEqual([64, 64]);
  const offset = (2 * view.width + 3) * 4;
  expect([...pixels.slice(offset, offset + 4)]).toEqual([41, 42, 43, 44]);
});

it("keeps target colors and numbers tied to identity when reordering or replacing a row", () => {
  const [a, b, c] = targetBadges(["a", "b", "c"]);
  const next = targetBadges(["new", "c", "a"], [a, b, c]);
  expect(next).toEqual([{ ...b, id: "new" }, c, a]);
  expect(new Set(next.map(m => m.color)).size).toBe(3);
});

it("keeps the three initial target numbers distinct at full width", () => {
  const boxes = [699, 712, 725].map(x => ({ x, y: 482, width: 155, height: 116 }));
  const labels = badgePositions(boxes, 0, 2);
  expect(labels.size).toBe(3);
  for (const [i, p] of labels) for (const [j, q] of labels) {
    if (i < j) expect(Math.max(Math.abs(boxes[i].x + p.x - boxes[j].x - q.x), Math.abs(p.y - q.y))).toBeGreaterThanOrEqual(34);
  }
});

it("keeps the floating fovea inside the wide view and off the neighboring target", () => {
  const size = { width: 720, height: 540 };
  const panel = { width: 202, height: 108 };
  const box = { x: 650, y: 525, width: 64, height: 64 };
  const above = { x: 650, y: 455, width: 64, height: 64 };
  const position = calloutPosition(box, frame, size, panel, [above]);
  expect(position.top).toBeGreaterThan((box.y + box.height) / 2);
  expect(position.top + panel.height).toBeLessThan(size.height);
});

it("projects each active mirror from its own planned angles, including the transfer and braking endpoints", () => {
  const visits = runSimulation(demoRig(), rigTargets(), 2).filter(t => t.pass === 2);
  const planned = visits.filter(t => t.kind === "planned");
  expect(planned).toHaveLength(3);
  const project = mirrorPaths((eye, points) => points.map(p => ({ x: p.x + (eye === "L" ? 10 : 20), y: p.y })));
  const paths = project(planned);
  for (const [eye, side, index, offset] of [["L", "left", 1, 10], ["R", "right", 2, 20]] as const) {
    expect(paths[eye]).toHaveLength(2);
    const samples = planned[index].motion.samples;
    const { id, points: trace, exposure } = paths[eye][1];
    expect(id).toBe(planned[index].target.id);
    const marker = planned[index].schedule.markers[0];
    expect(exposure.map(i => trace[i])).toEqual([marker.tOffsetUs, marker.tOffsetUs + marker.pulseUs].map(t => {
      const { x, y } = samples.find(p => p.tOffsetUs === t)!.angles[side];
      return { x: x + offset, y };
    }));
    for (const i of [0, -1]) {
      const { x, y } = samples.at(i)!.angles[side];
      expect(trace.at(i)).toEqual({ x: x + offset, y });
    }
    expect(trace.length).toBeGreaterThan(3);
  }
});

it("highlights separate left and right object pulses on the projected visit", () => {
  const [target] = rigTargets();
  target.program = { kind: "object", exposureUs: 2000, rightExposureUs: 4000 };
  const turns = runSimulation(demoRig(), [target], 1).filter(t => t.kind === "planned");
  const paths = mirrorPaths((_, points) => points)(turns);
  const [lOpen, lClose] = paths.L[0].exposure;
  const [rOpen, rClose] = paths.R[0].exposure;
  expect(lOpen).toBeLessThan(lClose);
  expect(lClose).toBeLessThan(rOpen);
  expect(rOpen).toBeLessThan(rClose);
});

it("highlights the response-compensated angular interval through an early splice", () => {
  const rig = demoRig();
  const [, target] = rigTargets();
  const delayUs = 5_350;
  const [visit] = runSimulation({ ...rig, triggerDelayUs: delayUs, kinetics: { ringLeadUs: 3_000 },
    motion: { ...rig.motion, handoffAdvanceUs: delayUs } }, [target], 1);
  if (visit?.kind !== "planned") throw new Error("Expected a calibrated ring visit");
  const [marker] = visit.schedule.markers;
  const trimmed = throughExposure(visit);
  const { points, exposure: [open, close] } = mirrorPaths((_, points) => points)([trimmed]).L[0];
  const expectedOpen = visit.motion.samples.find(sample => sample.tOffsetUs === marker.tOffsetUs - delayUs);
  expect(trimmed.schedule.markers).toEqual(visit.schedule.markers);
  expect(visit.motion.handoff.tOffsetUs).toBe(marker.tOffsetUs + marker.pulseUs - delayUs);
  expect(open).toBeGreaterThanOrEqual(0);
  expect(close).toBe(points.length - 1);
  expect(points[open]).toEqual(expectedOpen?.angles.left);
  expect(points[close]).toEqual(visit.motion.handoff.position.left);
});

it("links both target strip layouts to the visible box edge with 45-degree bends", () => {
  const view = { x: 14, y: 43, width: 640, height: 480 };
  const box = { x: 584, y: 88, width: 84, height: 63 };
  for (const tile of [{ x: 675, y: 365, width: 144, height: 140 }, { x: 25, y: 567, width: 192, height: 60 }]) {
    const points = targetConnector(tile, box, view);
    expect(points.at(-1)).toEqual(tile.x > 654 ? { x: 654, y: 119.5 } : { x: 626, y: 151 });
    points.slice(1).forEach((p, i) => {
      const dx = Math.abs(p.x - points[i].x), dy = Math.abs(p.y - points[i].y);
      expect(dx === 0 || dy === 0 || dx === dy).toBe(true);
    });
  }
});

it("clips the highlighted voltage trace at the strobe edges and leaves unexposed eyes blank", () => {
  const loop = {
    periodUs: 20000, samples: [0, 10000, 20000].map(t => ({ t, L: { x: t / 1000, y: 3 }, R: { x: 1, y: 5 } })),
    exposures: [
      { id: "ring", eye: "L" as const, startUs: 6500, endUs: 12100 },
      { id: "stereo", eye: "L" as const, startUs: 1200, endUs: 1800 },
      { id: "stereo", eye: "R" as const, startUs: 1300, endUs: 1900 },
    ],
  };
  expect(eyeTrace(loop, "L", "ring").windows[0].points.map(p => p.x)).toEqual([6.5, 10, 12.1]);
  expect(eyeTrace(loop, "R", "ring").windows).toEqual([]);
  expect(eyeTrace(loop, "L", "stereo").windows).toMatchObject([{ startUs: 1200, endUs: 1800 }]);
  expect(eyeTrace(loop, "R", "stereo").windows).toMatchObject([{ startUs: 1300, endUs: 1900 }]);
  expect(eyeTrace(loop, "L", null).windows).toEqual([]);
});

it("wraps a measured shutter close into the next turn of the voltage plot", () => {
  const monitor = new LoopMonitor();
  const visits = runSimulation(demoRig(), rigTargets(), 2).filter(t => t.kind === "planned");
  const origin = visits[0].schedule.startUs;
  const boundary = visits[3].schedule.startUs;
  for (const visit of visits.slice(0, 3)) monitor.start(visit);
  const target = visits[2].target.id;
  monitor.expose(visits[2], "R", { riseUs: boundary - 500, fallUs: boundary + 1_250 });
  monitor.start(visits[3]);
  const loop = monitor.read()!;
  const periodUs = boundary - origin;
  expect(loop.exposures).toEqual([{ id: target, eye: "R", startUs: periodUs - 500, endUs: periodUs + 1_250 }]);
  const { windows } = eyeTrace(loop, "R", target);
  expect(windows).toMatchObject([
    { startUs: periodUs - 500, endUs: periodUs, continuation: false },
    { startUs: 0, endUs: 1_250, continuation: true },
  ]);
  expect(windows.map(w => w.points.map(p => p.t))).toEqual([
    [periodUs - 500, ...loop.samples.filter(p => p.t > periodUs - 500 && p.t < periodUs).map(p => p.t), periodUs],
    [0, ...loop.samples.filter(p => p.t > 0 && p.t < 1_250).map(p => p.t), 1_250],
  ]);
});

it("drops an interrupted pass and plots one full loop after an edit", () => {
  const monitor = new LoopMonitor();
  const turns = runSimulation(demoRig(), rigTargets(), 3).filter(t => t.kind === "planned");
  monitor.start(turns[0]);
  monitor.resetPlot(turns[0].pass);
  for (const t of turns.slice(1, 6)) monitor.start(t);
  expect(monitor.read()).toBeNull();
  expect(monitor.rateHz).toBe(1e6 / (turns[3].schedule.startUs - turns[0].schedule.startUs));
  monitor.start(turns[6], turns[6].schedule.startUs + 400);
  const loop = monitor.read()!;
  expect(loop.periodUs).toBe(turns[6].schedule.startUs - turns[3].schedule.startUs);
  expect(monitor.rateHz).toBe(1e6 / (loop.periodUs + 400));
  expect(loop.samples[0].t).toBe(0);
  expect(loop.samples.at(-1)!.t).toBe(loop.periodUs);
  expect(loop.samples.every(({ t }, i) => !i || t > loop.samples[i - 1].t)).toBe(true);
  expect(loop.exposures).toEqual([]);
});

it("times a bank boundary and its internal splices on the same clock", () => {
  const monitor = new LoopMonitor();
  const turns = runSimulation(demoRig(), rigTargets(), 4).filter(t => t.kind === "planned");
  const starts = [turns[0], turns[3], turns[6], turns[9]];
  monitor.start(starts[0], starts[0].schedule.startUs + 5_350, true, true);
  monitor.start(starts[1], starts[1].schedule.startUs, true, true);
  expect(monitor.rateHz).toBe(1e6 / (starts[1].schedule.startUs - starts[0].schedule.startUs));
  monitor.start(starts[2], starts[2].schedule.startUs + 5_350);
  expect(monitor.rateHz).toBe(1e6 / (starts[2].schedule.startUs - starts[1].schedule.startUs));
  monitor.start(starts[3], starts[3].schedule.startUs + 300);
  expect(monitor.rateHz).toBe(1e6 / (starts[3].schedule.startUs - starts[2].schedule.startUs - 5_050));
});
