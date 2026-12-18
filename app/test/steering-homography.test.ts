// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The native pose link's volts → homography chain against the host's
// `A2H(V2A(volts))` on a grid, for fits as the extrinsic calibration makes
// them and as the controller stores them, through the eye models the motion
// node hands the stream.

import { describe, expect, it } from "vitest";
import Regression from "core/Regression";
import { __steeringHomography, type EyeModel } from "core/Motion";
import type { Point2d } from "core/Geometry";
import type { Mat } from "core/Vision";
import { useCoordinateConversions, type ExtrinsicConversions } from "@lib/coordinate-conversions";
import { motionCalibration, type FittedMap } from "@lib/motion-calibration";
import { steeringFrom, steeringPayload } from "@lib/controller-calibration";

const KEYS = ["x", "y"] as (keyof Point2d)[];
const H_KEYS = Array.from({ length: 9 }, (_, e) => String(e));

/** A plausible eye: a mildly nonlinear mirror and a pinhole fovea panned
 *  across the wide frame. */
function eye(gain: number, skew: number) {
  const angle = (v: Point2d): Point2d => ({
    x: gain * v.x + skew * v.y + 2e-4 * v.x * v.x - 1e-5 * v.x * v.y * v.y + 1e-3,
    y: gain * v.y - skew * v.x + 1e-4 * v.y * v.y + 2e-5 * v.x * v.x * v.y - 2e-3,
  });
  const homography = (a: Point2d) => [
    0.97 + 2e-3 * a.x, 4e-4 * a.y, 640 + 820 * a.x + 3 * a.x * a.x,
    -3e-4 * a.x, 1.02 + 2e-3 * a.y, 480 + 805 * a.y - 2 * a.y * a.y,
    1e-4 * a.x, -1e-4 * a.y, 1 + 3e-4 * a.x * a.y,
  ];
  const volts: Point2d[] = [], angles: Point2d[] = [], hs: Record<string, number>[] = [];
  for (let x = -60; x <= 60; x += 7.5)
    for (let y = -60; y <= 60; y += 7.5) {
      const v = { x, y };
      volts.push(v);
      angles.push(angle(v));
      hs.push(Object.fromEntries(homography(angle(v)).map((h, e) => [String(e), h])));
    }
  const config = { ply: [3, 2, 1, 0], log: [], exp: [] };
  const V2A = new Regression<Point2d, Point2d>(KEYS, KEYS, config).fit(volts, angles);
  const A2V = new Regression<Point2d, Point2d>(KEYS, KEYS, config).fit(angles, volts);
  const A2H = new Regression<Point2d, Record<string, number>>(KEYS, H_KEYS, { ply: [2, 1, 0], log: [], exp: [] }).fit(angles, hs);
  return { V2A, A2V, A2H } as unknown as ExtrinsicConversions;
}

type Eyes = { LE: ExtrinsicConversions; RE: ExtrinsicConversions };
const DRIFT = { L: { x: 0.0123, y: -0.0045 }, R: { x: -0.008, y: 0.0031 } };

function parity({ LE, RE }: Eyes) {
  const conv = useCoordinateConversions({ LE, RE, CI: { undistort: null }, config: { drift_l: DRIFT.L, drift_r: DRIFT.R } });
  const fitted = (e: ExtrinsicConversions) => ({ A2V: e.A2V as unknown as FittedMap, V2A: e.V2A as unknown as FittedMap });
  const { eyeModels } = motionCalibration({
    id: "parity",
    steering: { L: fitted(LE), R: fitted(RE) },
    drift: DRIFT,
    baselineMm: 120,
    homographies: { L: LE.A2H as never, R: RE.A2H as never },
  });
  let abs = 0, rel = 0, points = 0;
  for (const [i, side] of (["L", "R"] as const).entries())
    for (let x = -60; x <= 60; x += 1.25)
      for (let y = -60; y <= 60; y += 1.25) {
        const volts = { x: x + 0.1, y: y - 0.05 };
        const host = Array.from(conv.A2H[side](conv.V2A[side](volts)) as Mat<Float64Array>);
        const native = __steeringHomography(eyeModels![i] as EyeModel, volts)!;
        for (const [e, h] of host.entries()) {
          const d = Math.abs(native[e]! - h);
          abs = Math.max(abs, d);
          rel = Math.max(rel, d / Math.max(1, Math.abs(h)));
        }
        points++;
      }
  return { points, abs, rel };
}

describe("native steering chain", () => {
  it("matches the host chain of fresh extrinsic fits to double rounding", () => {
    const result = parity({ LE: eye(0.011, 2e-4), RE: eye(0.0105, -3e-4) });
    console.log(`steering parity, fresh fits: ${result.points} points, max |ΔH| ${result.abs.toExponential(2)}, max rel ${result.rel.toExponential(2)}`);
    expect(result.points).toBe(2 * 97 * 97);
    expect(result.rel).toBeLessThan(1e-12);
  });

  it("matches the host chain of a stored calibration to double rounding", () => {
    const stored = (e: ExtrinsicConversions) =>
      steeringFrom(steeringPayload({ A2V: e.A2V as never, V2A: e.V2A as never, A2H: e.A2H as never })) as unknown as ExtrinsicConversions;
    const result = parity({ LE: stored(eye(0.011, 2e-4)), RE: stored(eye(0.0105, -3e-4)) });
    console.log(`steering parity, stored records: ${result.points} points, max |ΔH| ${result.abs.toExponential(2)}, max rel ${result.rel.toExponential(2)}`);
    expect(result.rel).toBeLessThan(1e-12);
  });

  it("hands no map to the stream for an A2H of another expansion", () => {
    const fit = eye(0.011, 2e-4);
    const { eyeModels } = motionCalibration({
      id: "linear",
      steering: { L: fit as never, R: fit as never },
      baselineMm: 120,
      homographies: { L: { expansions: ["x", ""], parameters: {} }, R: fit.A2H as never },
    });
    expect(eyeModels![0]).not.toHaveProperty("a2h");
    expect(__steeringHomography(eyeModels![0] as EyeModel, { x: 1, y: 1 })).toBeNull();
    expect((eyeModels![1] as { a2h: number[][] }).a2h).toHaveLength(9);
  });
});
