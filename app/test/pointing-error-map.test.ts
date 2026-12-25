// The smooth part of the steering fits' error, from what each pose leaves.

import { describe, expect, it } from "vitest";
import { MAP_SIDE, pointingErrorMap } from "@lib/pointing-error-map";
import type { PointingError } from "@lib/drift-solve";

const FIELD = { x: 0.13, y: 0.11 };
const at = (i: number) => ({ x: ((i % 5) / 2 - 1) * FIELD.x, y: (Math.floor(i / 5) / 2 - 1) * FIELD.y });
/** A bowl of 0.4 mrad in the left eye's tilt; the right eye's error has no pattern. */
const bowl = ({ x, y }: { x: number; y: number }) => 0.4e-3 * ((x / FIELD.x) ** 2 - (y / FIELD.y) ** 2);
const errors = (poses: number[]): PointingError[] => poses.flatMap(pose => {
  const angle = at(pose);
  return [
    { pose, eye: "L" as const, angle, error: { x: 0, y: bowl(angle) } },
    { pose, eye: "R" as const, angle, error: { x: 0, y: 0.3e-3 * Math.sin(pose * 12.9898) } },
  ];
});
const all = Array.from({ length: 25 }, (_, i) => i);

describe("pointingErrorMap", () => {
  it("finds a smooth error, which holds for poses the fit has not seen, unlike scatter", () => {
    const { L, R, side } = pointingErrorMap(errors(all), FIELD)!;
    expect(side).toBe(MAP_SIDE);
    expect(L.rms / L.measured).toBeGreaterThan(0.9);
    expect(L.left / L.measured).toBeLessThan(0.1);
    expect(L.heldOut / L.measured).toBeLessThan(0.2);
    expect(R.heldOut / R.measured).toBeGreaterThan(0.9);
    // Row by row from the top left: the middle of a side column and of the top row.
    expect(L.y[21]).toBeCloseTo(0.4e-3, 4);
    expect(L.y[3]).toBeCloseTo(-0.4e-3, 4);
  });

  it("draws nothing outside the poses' outline and stays small enough to publish", () => {
    const map = pointingErrorMap(errors(all.filter(i => i % 5 < 3)), FIELD)!;
    expect(map.L.y.map((v, i) => (v === null) === (i % MAP_SIDE > 3))).not.toContain(false);
    expect([map.L, map.R].flatMap(e => [...e.x, ...e.y]).length).toBeLessThanOrEqual(400);
  });

  it("answers null while the poses only just fix a quadratic", () => {
    expect(pointingErrorMap(errors(all.slice(0, 6)), FIELD)).toBeNull();
  });
});
