import { expect, it, vi } from "vitest";
import { eyeRefusals, flownAt, flownVolts, mirrorRefusal, shortBy, shortText, withinRange } from "@lib/mirror-refusal";

const range = Object.assign(new Error("x"), { code: "Range" });

it("names planner codes and keeps other errors as detail", () => {
  expect(mirrorRefusal(range)).toEqual({ fault: "Range", detail: null });
  expect(mirrorRefusal(new Error("The L mirror is held by multi-fovea")))
    .toEqual({ fault: "Refused", detail: "The L mirror is held by multi-fovea" });
});

it("publishes changes, reports only the first refusal, clears on accept", () => {
  const publish = vi.fn();
  const first = vi.fn();
  const r = eyeRefusals(publish, first);
  r.refuse("L", range);
  r.refuse("L", range);
  expect(first).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledOnce();
  expect(r.current).toEqual({ L: { fault: "Range", detail: null }, R: null });
  r.accept("R");
  expect(publish).toHaveBeenCalledOnce();
  r.accept("both");
  expect(r.current).toEqual({ L: null, R: null });
  r.refuse("both", range);
  expect(first).toHaveBeenCalledTimes(2);
});

it("stops a volts target at the edge, unchanged when the edge is unknown", () => {
  expect(withinRange({ x: 9, y: -0.5 }, 5)).toEqual({ x: 5, y: -0.5 });
  expect(withinRange({ x: -9, y: 7 }, 5)).toEqual({ x: -5, y: 5 });
  expect(withinRange({ x: 4.9, y: -5 }, 5)).toEqual({ x: 4.9, y: -5 });
  expect(withinRange({ x: 9, y: 9 }, null)).toEqual({ x: 9, y: 9 });
});

it("says in degrees how far short an eye stops, for a target in volts or in angles", () => {
  // A hundredth of a radian per volt, pointing 0.1 rad off at 0 V.
  const map = { volts: (a: { x: number; y: number }) => ({ x: 100 * (a.x - 0.1), y: 100 * a.y }), angle: (v: { x: number; y: number }) => ({ x: v.x / 100 + 0.1, y: v.y / 100 }) };
  const degrees = (rad: number) => expect.closeTo(rad * 180 / Math.PI, 9);
  expect(shortBy({ x: 3, y: -4 }, { volts: { x: 13, y: -14 } }, map)).toEqual(degrees(0.05));
  expect(shortBy({ x: 3, y: 0 }, { angles: { x: 0.23, y: 0 } }, map)).toEqual(degrees(0.03));
  expect(shortBy({ x: 0, y: 0 }, { volts: { x: 5, y: 5 } }, map)).toBeNull();
  expect(flownAt({ x: 3, y: 0 }, { angles: { x: 0.23, y: 0 } }, map)).toEqual({ x: expect.closeTo(0.2, 9), y: 0 });
  expect(flownAt({ x: 0, y: 0 }, { angles: { x: 0.23, y: 0 } }, map)).toEqual({ x: 0.23, y: 0 });
});

it("says no more than the shortfall where the two fits are no exact inverses", () => {
  const map = { volts: (a: { x: number; y: number }) => ({ x: a.x * 100, y: a.y * 100 }), angle: (v: { x: number; y: number }) => ({ x: v.x / 100 + 0.001, y: v.y / 100 }) };
  expect(shortBy({ x: 0.05, y: 0 }, { angles: { x: 1, y: 0 } }, map)).toBeCloseTo(0.0005 * 180 / Math.PI, 9);
  expect(flownVolts({ x: 5, y: 0 }, { angles: { x: 1, y: 0 } }, map)).toEqual({ x: 95, y: 0 });
});

it("shows a shortfall in degrees, none that would read as zero", () => {
  expect([null, 0.004, 0.25, 3.14].map(shortText)).toEqual([undefined, undefined, "0.25°", "3.1°"]);
});
