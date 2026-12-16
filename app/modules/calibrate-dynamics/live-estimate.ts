// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { measurementEyes, type LiveSettings } from "./live-plan";
import type { Axis, Spot } from "./analysis";
import { fitPulseClock, interiorPulse } from "./clock";
import { settledArms } from "./identification";

export type LiveObservation = {
  eye: "L" | "R";
  axis: Axis;
  riseUs: number;
  fallUs: number;
  reversalUs: number;
  visit: number;
  spot?: Spot;
};

type Sample = [ms: number, px: number];

// The LED can drift between visits. Subtracting each visit's mean leaves
// position = slope * |time| + slope * delay * direction, centered per visit.
function pairedVisit(samples: Sample[], sweepUs: number) {
  const [rise, fall] = settledArms(samples, sweepUs);
  if (!rise.length || !fall.length) return [];
  const points = rise.concat(fall);
  let time = 0, pixel = 0;
  for (const [t, p] of points) {
    time += Math.abs(t);
    pixel += p;
  }
  const n = points.length;
  const direction = (rise.length - fall.length) / n;
  return points.map(([t, p]) => ({
    x: Math.abs(t) - time / n, y: p - pixel / n, d: -Math.sign(t) - direction,
  }));
}

function fitVisits(visits: ReturnType<typeof pairedVisit>[]) {
  const points = visits.flat();
  const n = points.length;
  let xx = 0, xd = 0, dd = 0, xy = 0, dy = 0;
  for (const { x, d, y } of points) {
    xx += x * x;
    xd += x * d;
    dd += d * d;
    xy += x * y;
    dy += d * y;
  }
  const det = xx * dd - xd * xd;
  const df = n - visits.length - 2;
  if (!(det > dd * n && df > 0)) throw new Error("Insufficient sweep coverage. Check the LED position and repeat.");
  const slope = (xy * dd - dy * xd) / det;
  const offset = (dy * xx - xy * xd) / det;
  const delayMs = offset / slope;
  const speedPxMs = Math.abs(slope);
  const rmsPx = Math.sqrt(points.reduce((sum, { x, d, y }) =>
    sum + (y - slope * x - offset * d) ** 2, 0) / df);
  if (!(delayMs > 0 && delayMs < 9 && rmsPx < 0.25 * speedPxMs))
    throw new Error("Unresolved delay. Keep the rig and LED still and check spot contrast.");
  const leverage = (xx + 2 * delayMs * xd + delayMs ** 2 * dd) / det;
  const errorUs = 1000 * rmsPx * Math.sqrt(leverage) / speedPxMs;
  return { delayUs: 1000 * delayMs, speedPxMs, rmsPx, n, errorUs };
}

export function estimateLive(rows: LiveObservation[], settings: Pick<LiveSettings, "eye" | "hz" | "dutyPct"> & { sweepUs: number }) {
  const { hz, dutyPct, sweepUs } = settings;
  if (!(Number.isFinite(hz) && hz > 0 && dutyPct > 0 && dutyPct < 100 && sweepUs > 9000))
    throw new Error("Check PWM frequency, duty cycle and sweep duration.");
  if (rows.some(r => r.spot?.rejection))
    throw new Error("Clipped or saturated spot. Center the LED and lower its brightness.");
  const clock = fitPulseClock(rows.map(({ riseUs, fallUs, spot }) => ({ riseUs, fallUs, lit: !!spot })), hz, dutyPct);
  function channel(eye: LiveObservation["eye"], axis: Axis) {
    const byVisit = new Map<number, Sample[]>();
    for (const r of rows) {
      if (r.eye !== eye || r.axis !== axis || !r.spot) continue;
      const pulse = interiorPulse(clock, dutyPct, r.riseUs, r.fallUs);
      if (!pulse) continue;
      const dt = pulse.pulseUs - r.reversalUs;
      const t = dt - 2 * sweepUs * Math.round(dt / (2 * sweepUs));
      const samples = byVisit.get(r.visit) ?? [];
      samples.push([t / 1000, r.spot[axis]]);
      byVisit.set(r.visit, samples);
    }
    try {
      const pairs = Array.from(byVisit.values(), samples => pairedVisit(samples, sweepUs)).filter(p => p.length);
      if (pairs.length < 12) throw new Error("Need 12 visits with flashes in both directions. Check LED brightness.");
      const { errorUs, ...fit } = fitVisits(pairs.filter((_, i) => i % 3 !== 2));
      const check = fitVisits(pairs.filter((_, i) => i % 3 === 2));
      const uncertaintyUs = Math.ceil(Math.max(2 * errorUs, Math.abs(check.delayUs - fit.delayUs) + 2 * check.errorUs));
      if (!(uncertaintyUs < 250)) throw new Error("Inconsistent sweeps. Keep the rig and LED still and repeat.");
      return { eye, axis, ...fit, validationUs: check.delayUs, uncertaintyUs, validationCount: check.n };
    } catch (error) {
      throw new Error(eye + " " + axis.toUpperCase() + " · " + (error instanceof Error ? error.message : String(error)));
    }
  }
  const channels = measurementEyes(settings.eye).flatMap(eye => [channel(eye, "x"), channel(eye, "y")]);
  const correctionUs = Math.round(channels.reduce((sum, c) => sum + c.delayUs, 0) / channels.length);
  if (channels.some(c => Math.abs(c.delayUs - correctionUs) + c.uncertaintyUs >= 250))
    throw new Error("A shared correction cannot fit the measured axes within 250 µs. Check alignment and repeat.");
  return { clock, channels, correctionUs };
}

export type LiveEstimate = ReturnType<typeof estimateLive>;
