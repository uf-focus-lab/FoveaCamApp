// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The mirror as the rig has it, written from the transfer functions and
// independent of lib/Motion: the segments a controller played, evaluated
// once per 20 kHz tick and held, drive a fifth-order Bessel driver filter
// (optional) and the mirror pole pair, integrated by RK4 every microsecond.

import type { PlayedSegment } from "./motion-controller.ts";

export const TICK_US = 50;
const BESSEL_CORNER = 2.42741070215263;

export interface PhysicalAxis {
  /** -3 dB corner of the driver filter; 0 without one. */
  cornerHz: number;
  resonanceHz: number;
  q: number;
}

function bezier(a: number, b: number, c: number, d: number, u: number) {
  const v = 1 - u;
  return v * v * v * a + 3 * u * v * v * b + 3 * u * u * v * c + u * u * u * d;
}

/** The written drive at controller time `t`: the segment value at the start of its tick. */
export function drive(segments: PlayedSegment[], t: number): { x: number; y: number } {
  const tick = Math.floor(t / TICK_US) * TICK_US;
  let lo = 0;
  let hi = segments.length - 1;
  if (tick < segments[0].start) return { x: segments[0].p0x, y: segments[0].p0y };
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segments[mid].start <= tick) lo = mid;
    else hi = mid - 1;
  }
  const s = segments[lo];
  const u = Math.min(1, (tick - s.start) / s.dur);
  return { x: bezier(s.p0x, s.p1x, s.p2x, s.p3x, u), y: bezier(s.p0y, s.p1y, s.p2y, s.p3y, u) };
}

class Axis {
  private readonly wn: number;
  private readonly wr: number;
  private readonly q: number;
  private readonly filtered: boolean;
  private s = new Float64Array(7);
  private readonly k = [new Float64Array(7), new Float64Array(7), new Float64Array(7), new Float64Array(7)];
  private readonly tmp = new Float64Array(7);

  constructor(p: PhysicalAxis, rest: number) {
    this.filtered = p.cornerHz > 0;
    this.wn = (2 * Math.PI * p.cornerHz * 1e-6) / BESSEL_CORNER;
    this.wr = 2 * Math.PI * p.resonanceHz * 1e-6;
    this.q = p.q;
    this.s[0] = rest / 945;
    this.s[5] = rest;
  }

  get position() {
    return this.s[5];
  }

  private derivative(s: Float64Array, u: number, d: Float64Array) {
    let filtered = u;
    d.fill(0);
    if (this.filtered) {
      for (let i = 0; i < 4; i++) d[i] = this.wn * s[i + 1];
      d[4] = this.wn * (u - 945 * s[0] - 945 * s[1] - 420 * s[2] - 105 * s[3] - 15 * s[4]);
      filtered = 945 * s[0];
    }
    d[5] = s[6];
    d[6] = this.wr * this.wr * (filtered - s[5]) - (this.wr / this.q) * s[6];
  }

  step(u: number, h: number) {
    const w = [0, 0.5, 0.5, 1];
    for (let stage = 0; stage < 4; stage++) {
      for (let i = 0; i < 7; i++) this.tmp[i] = stage ? this.s[i] + w[stage] * h * this.k[stage - 1][i] : this.s[i];
      this.derivative(this.tmp, u, this.k[stage]);
    }
    for (let i = 0; i < 7; i++)
      this.s[i] += (h * (this.k[0][i] + 2 * this.k[1][i] + 2 * this.k[2][i] + this.k[3][i])) / 6;
  }
}

const YIELD_STEPS = 50_000;

/**
 * Mirror position in d every microsecond over [from, until), starting at rest
 * on the drive at `from`. Yields to the event loop so a running stream keeps
 * its host alive.
 */
export async function simulate(segments: PlayedSegment[], axis: PhysicalAxis, from: number, until: number) {
  const start = drive(segments, from);
  const x = new Axis(axis, start.x);
  const y = new Axis(axis, start.y);
  const n = Math.ceil(until - from);
  const out = { from, x: new Float64Array(n), y: new Float64Array(n) };
  for (let i = 0; i < n; i++) {
    if (i % YIELD_STEPS === YIELD_STEPS - 1) await new Promise((resolve) => setImmediate(resolve));
    out.x[i] = x.position;
    out.y[i] = y.position;
    const u = drive(segments, from + i);
    x.step(u.x, 1);
    y.step(u.y, 1);
  }
  return out;
}
