// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Evaluation of the calibrations format-4 recordings carry.
// spec: docs/spec/application/viewer.md#footprints

import type { RecordedEyeCalibration, RecordedRegression } from "../../../docs/schema/fovea.js";
import type { CommandSegment, Vec2 } from "./motion-record.js";

/** d units per differential volt (half the DAC code over the 400 V span). */
export const D_PER_VOLT = 65535 / 400;

const TERM = /^([A-Za-z_]\w*)(?:\^\{(-?\d+)\})?$/;

function term(expansion: string, input: Readonly<Record<string, number>>): number {
  if (expansion === "") return 1;
  let value = 1;
  for (const factor of expansion.split(" * ")) {
    const match = TERM.exec(factor.trim());
    const base = match ? input[match[1]!] : undefined;
    if (base === undefined) return NaN;
    value *= base ** Number(match![2] ?? 1);
  }
  return value;
}

/** One output of a fitted regression at `input`. */
export function predict(fit: RecordedRegression, target: string, input: Readonly<Record<string, number>>): number {
  const row = fit.parameters[target];
  if (!row || row.length !== fit.expansions.length) return NaN;
  return fit.expansions.reduce((sum, expansion, i) => sum + row[i]! * term(expansion, input), 0);
}

/** Frame pixels to wide pixels at a mirror angle, 3×3 row-major; null when the
 *  fit does not produce a finite matrix. */
export function homographyAt(eye: RecordedEyeCalibration, angle: Vec2): number[] | null {
  const h = Array.from({ length: 9 }, (_, i) => predict(eye.a2h, String(i), angle));
  return h.every(Number.isFinite) ? h : null;
}

function cubic(c: readonly number[], { x, y }: Vec2): number {
  const terms = [x * x * x, x * x * y, x * y * y, y * y * y, x * x, x * y, y * y, x, y, 1];
  return terms.reduce((sum, t, i) => sum + (c[i] ?? NaN) * t, 0);
}

/** Mirror angle for a drive in d units. */
export function angleOfD(eye: RecordedEyeCalibration, d: Vec2): Vec2 {
  const volts = { x: d.x / D_PER_VOLT, y: d.y / D_PER_VOLT };
  return { x: cubic(eye.v2a.x, volts) + eye.drift.x, y: cubic(eye.v2a.y, volts) + eye.drift.y };
}

export function projectPoint(h: readonly number[], x: number, y: number): Vec2 | null {
  const w = h[6]! * x + h[7]! * y + h[8]!;
  if (!Number.isFinite(w) || Math.abs(w) < 1e-9) return null;
  const p = { x: (h[0]! * x + h[1]! * y + h[2]!) / w, y: (h[3]! * x + h[4]! * y + h[5]!) / w };
  return Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
}

const SAMPLES_PER_SEGMENT = 8;

function bezier({ p0, p1, p2, p3 }: CommandSegment, t: number): Vec2 {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}

/** Where the centre of a `width`×`height` frame points along the commanded
 *  segments, in wide pixels. */
export function centrePath(
  eye: RecordedEyeCalibration,
  segments: readonly CommandSegment[],
  width: number,
  height: number,
): Vec2[] {
  if (!(width > 0) || !(height > 0)) return [];
  const out: Vec2[] = [];
  segments.forEach((segment, index) => {
    for (let i = index === 0 ? 0 : 1; i <= SAMPLES_PER_SEGMENT; i++) {
      const angle = angleOfD(eye, bezier(segment, i / SAMPLES_PER_SEGMENT));
      const h = homographyAt(eye, angle);
      const p = h && projectPoint(h, width / 2, height / 2);
      if (p) out.push(p);
    }
  });
  return out;
}
