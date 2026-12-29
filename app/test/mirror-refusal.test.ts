import { expect, it, vi } from "vitest";
import { plannedMap, type SteeringFit } from "@lib/motion-calibration";
import { statusView } from "@lib/motion-status";
import { eyeRefusals, flownAt, flownVolts, mirrorRefusal, refusalOf, shortBy, shortText, withinRange } from "@lib/mirror-refusal";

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

it("reads a refusal of an eye from a motion status, of both from one that names none", () => {
  const eyes = (status: Parameters<typeof statusView>[0]) => [refusalOf(statusView(status), "L"), refusalOf(statusView(status), "R")];
  const refused = { fault: "Range", detail: null };
  expect(eyes({ kind: "refused", eye: "R", fault: "Range" })).toEqual([null, refused]);
  expect(eyes({ kind: "refused", fault: "Range" })).toEqual([refused, refused]);
  expect(eyes({ kind: "stream", eye: "L", fault: "underrun" })).toEqual([null, null]);
  expect(refusalOf(null, "L")).toBeNull();
});

it("stops a volts target at the edge, unchanged when the edge is unknown", () => {
  expect(withinRange({ x: 9, y: -0.5 }, 5)).toEqual({ x: 5, y: -0.5 });
  expect(withinRange({ x: -9, y: 7 }, 5)).toEqual({ x: -5, y: 5 });
  expect(withinRange({ x: 4.9, y: -5 }, 5)).toEqual({ x: 4.9, y: -5 });
  expect(withinRange({ x: 9, y: 9 }, null)).toEqual({ x: 9, y: 9 });
});

it("says how far short an eye stops, in the unit of its target", () => {
  // A hundredth of a radian per volt, pointing 0.1 rad off at 0 V.
  const map = { volts: (a: { x: number; y: number }) => ({ x: 100 * (a.x - 0.1), y: 100 * a.y }), angle: (v: { x: number; y: number }) => ({ x: v.x / 100 + 0.1, y: v.y / 100 }) };
  const degrees = (rad: number) => expect.closeTo(rad * 180 / Math.PI, 9);
  expect(shortBy({ x: 3, y: -4 }, { volts: { x: 13, y: -14 } }, map)).toEqual({ volts: 5 });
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

it.each([0.0012, 0.048])("says asked less flown for an angle %f rad past the edge of two cubic fits", (past) => {
  // Each fit is the other's inverse only near the middle, as measured ones are.
  const cubic = (gain: number, bend: number) => ({ predict: ({ x, y }: { x: number; y: number }) => ({ x: gain * x + bend * x ** 3, y: gain * y + bend * y ** 3 }) });
  const fit = { A2V: cubic(1500, 1500 * 4.7), V2A: cubic(1 / 1500, -4.7 / 1500 ** 3) } as unknown as SteeringFit;
  const map = plannedMap(fit, { x: 0.002, y: -0.001 }), edge = { x: 0.109, y: 0.02 }, asked = { x: edge.x + past, y: edge.y };
  const from = map.volts(asked), to = map.volts(edge), back = map.angle(to);
  expect(Math.hypot(back.x - edge.x, back.y - edge.y)).toBeGreaterThan(0.0006);
  expect(shortBy({ x: from.x - to.x, y: from.y - to.y }, { angles: asked }, map)).toBeCloseTo(past * 180 / Math.PI, 5);
});

it("shows a shortfall with its unit, none that would read as zero", () => {
  expect([null, 0.004, 0.25, 3.14, { volts: 0.004 }, { volts: 12 }].map(shortText)).toEqual([undefined, undefined, "0.25°", "3.1°", undefined, "12.0 V"]);
});
