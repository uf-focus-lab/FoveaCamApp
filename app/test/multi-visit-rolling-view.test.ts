// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { inField, steeringField } from "@modules/multi-fovea/planner/field";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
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
