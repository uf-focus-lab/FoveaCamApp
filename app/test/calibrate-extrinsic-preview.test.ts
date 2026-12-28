// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The Preview step shows where the mirrors go, not what lies past their range.

import { expect, it } from "vitest";
import type { Point2d } from "core/Geometry";
import type { SteeringFit } from "@lib/motion-calibration";
import { previewOf } from "@modules/calibrate-extrinsic/preview";

const scaled = (k: number) => ({ predict: ({ x, y }: Point2d) => ({ x: x * k, y: y * k }) });
const fit = { A2V: scaled(100), V2A: scaled(0.01) } as unknown as SteeringFit;

it("draws an eye at its edge and says how far short that is; the other one where it was sent", () => {
  const { preview, short } = previewOf({ L: { x: 30, y: 0 }, R: { x: 10, y: 5 } }, { L: { x: 10, y: 0 }, R: { x: 0, y: 0 } },
    { L: fit, R: fit }, ({ x, y }) => ({ x: x * 1000, y: y * 1000 }));
  expect(preview).toEqual({ pos: { L: { x: 20, y: 0 }, R: { x: 10, y: 5 } }, cursor_l: { x: 200, y: 0 }, cursor_r: { x: 100, y: 50 } });
  expect(short).toEqual({ L: expect.closeTo(0.1 * 180 / Math.PI, 9), R: null });
});
