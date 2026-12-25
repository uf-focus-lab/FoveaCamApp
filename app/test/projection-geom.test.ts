// The image of a marker that faces the camera from off the axis, against values derived by hand.

import { describe, expect, it } from "vitest";
import { CORNER_OBJ_POINTS, transformPoints } from "@lib/projection-geom";

const { tan, cos, sin, hypot } = Math;
type P = { x: number; y: number };
const edges = (toward: P, distance?: number) => {
  const [tl, tr, , bl] = transformPoints(CORNER_OBJ_POINTS, toward, distance) as [P, P, P, P];
  return { right: { x: tr.x - tl.x, y: tr.y - tl.y }, down: { x: bl.x - tl.x, y: bl.y - tl.y } };
};
const close = (a: P, b: P) => {
  expect(a.x).toBeCloseTo(b.x, 12);
  expect(a.y).toBeCloseTo(b.y, 12);
};

describe("transformPoints", () => {
  it("leaves a marker on the axis as it is", () => {
    transformPoints(CORNER_OBJ_POINTS, { x: 0, y: 0 }).forEach((p, i) => close(p, CORNER_OBJ_POINTS[i]!));
  });

  // At distance D and angle t the center lies at D(sin t, cos t). A step s along the marker moves the
  // image D·tan by s/cos²t in the direction of the angle and by s/cos t across it.
  it("a marker to the side is wider than tall", () => {
    const t = 0.15, { right, down } = edges({ x: t, y: 0 });
    close(right, { x: 1 / cos(t) ** 2, y: 0 });
    close(down, { x: 0, y: 1 / cos(t) });
  });

  it("a marker above or below is taller than wide", () => {
    const t = -0.13, { right, down } = edges({ x: 0, y: t });
    close(right, { x: 1 / cos(t), y: 0 });
    close(down, { x: 0, y: 1 / cos(t) ** 2 });
  });

  // The marker's verticals meet at the image of straight down, (0, -1/tan y): from (tan x, tan y) that
  // way leans by tan x / (tan y + 1/tan y).
  it("in a corner the vertical side leans and the horizontal one stays level", () => {
    const { right, down } = edges({ x: 0.1, y: 0.1 });
    expect(right.y / right.x).toBeCloseTo(0, 12);
    expect(down.x / down.y).toBeCloseTo(tan(0.1) / (tan(0.1) + 1 / tan(0.1)), 12);
  });

  it("keeps the size of a marker seen from any side", () => {
    for (const toward of [{ x: 0.15, y: 0.1 }, { x: -0.12, y: 0.13 }]) {
      const { right, down } = edges(toward), z = 1 / hypot(1, tan(toward.x), tan(toward.y));
      expect(right.x * down.y - right.y * down.x).toBeCloseTo(1 / z ** 3, 12);
    }
  });

  it("the nearer side of a close marker is larger", () => {
    const t = 0.15, d = 4;
    const [tl, tr, br, bl] = transformPoints(CORNER_OBJ_POINTS, { x: t, y: 0 }, d) as [P, P, P, P];
    expect(bl.y - tl.y).toBeCloseTo(1 / (cos(t) + 0.5 * sin(t) / d), 12);
    expect(br.y - tr.y).toBeCloseTo(1 / (cos(t) - 0.5 * sin(t) / d), 12);
  });
});
