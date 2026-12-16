// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
type Side = "L" | "R";
type Axis = "X" | "Y";
type Sample = [ms: number, px: number];
type Channel = { eye: Side; axis: Axis };
type Midpoint = { n: number[]; meanPx: number[]; stdPx: number[] };
type Evidence = {
  schema: string; synthetic?: boolean; controller: string; cameras: Record<Side, string>;
  measured: string; firmware: string; lpfHz: number;
  scope: { mode: string; riseShare: number; sweepUs: number; fullPeriodUs: number;
    scanHz: number; amplitudeDeg: number; ledNominalHz: number; dutyPct: number };
  timing: { scan_exposure_delay_us: number; fittedPwmHzControllerTime: number };
  motion: { source: string; gainDb: number; fits: (Channel & { samples: Sample[] })[] };
  midpointValidation: { runs: { source: string; gainDb: number; scanHz: number; saturated: boolean;
    results: (Channel & { uncorrected: Midpoint; corrected: Midpoint })[] }[] };
};

function arm(samples: Sample[]) {
  if (samples.length < 8) throw new Error("Too few samples on a sweep arm");
  const n = samples.length;
  const ms = samples.reduce((sum, [t]) => sum + Math.abs(t), 0) / n;
  const px = samples.reduce((sum, [, p]) => sum + p, 0) / n;
  const variance = samples.reduce((sum, [t]) => sum + (Math.abs(t) - ms) ** 2, 0);
  const covariance = samples.reduce((sum, [t, p]) => sum + (Math.abs(t) - ms) * (p - px), 0);
  if (variance < n) throw new Error("Insufficient time coverage on a sweep arm");
  return { n, ms, px, variance, covariance, samples };
}

function separation({ n, meanPx, stdPx }: Midpoint) {
  if (n.length !== 2 || !n.every(v => Number.isInteger(v) && v >= 4) ||
      meanPx.length !== 2 || !meanPx.every(Number.isFinite) ||
      stdPx.length !== 2 || !stdPx.every(v => Number.isFinite(v) && v >= 0))
    throw new Error("Missing forward or reverse validation observations");
  return Math.abs(meanPx[0] - meanPx[1]);
}

export function settledArms(samples: Sample[], sweepUs: number) {
  const sweepMs = sweepUs / 1000;
  if (!samples.every(s => Array.isArray(s) && s.length === 2 && s.every(Number.isFinite) && Math.abs(s[0]) <= sweepMs))
    throw new Error("Expected reversal-relative [ms, px] observations");
  // Keep the two settled arms of the 120 Hz triangle, excluding both rounded reversals.
  return [samples.filter(([t]) => t > 6 - sweepMs && t < -1), samples.filter(([t]) => t > 9)] as const;
}

export function fitArms(rising: Sample[], falling: Sample[]) {
  const left = arm(rising), right = arm(falling);
  const n = left.n + right.n;
  const variance = left.variance + right.variance;
  const slope = (left.covariance + right.covariance) / variance;
  const intercept = (side: typeof left) => side.px - slope * side.ms;
  const opticalDelayUs = 500 * (intercept(left) - intercept(right)) / slope;
  const error = (side: typeof left) => side.samples.reduce((sum, [t, px]) =>
    sum + (px - intercept(side) - slope * Math.abs(t)) ** 2, 0);
  const residualPx = Math.sqrt((error(left) + error(right)) / n);
  const speedPxPerMs = Math.abs(slope);
  if (!(opticalDelayUs > 0 && opticalDelayUs < 9000 && speedPxPerMs > 0 && residualPx < 0.25 * speedPxPerMs))
    throw new Error("Unresolved optical delay. Check spot contrast and keep the emitter still.");
  const leverage = 1 / left.n + 1 / right.n + (left.ms - right.ms + opticalDelayUs / 500) ** 2 / variance;
  const fitErrorUs = 1000 * residualPx / speedPxPerMs * Math.sqrt(leverage * n / (n - 3));
  return { opticalDelayUs, residualPx, speedPxPerMs, n, fitErrorUs, slope };
}

function fitAxis(samples: Sample[], sweepUs: number, correctionUs: number, before: Midpoint, after: Midpoint) {
  const { opticalDelayUs, residualPx, speedPxPerMs, n, fitErrorUs } = fitArms(...settledArms(samples, sweepUs));
  const beforePx = separation(before), afterPx = separation(after);
  if (!(afterPx < beforePx && afterPx < speedPxPerMs * 0.5 &&
      Math.abs(correctionUs - opticalDelayUs) < 250 && Math.abs(beforePx - 0.002 * speedPxPerMs * opticalDelayUs) < speedPxPerMs))
    throw new Error("Unresolved optical delay or inconsistent midpoint validation");
  const midpointSePx = Math.sqrt(after.stdPx.reduce((sum, s, i) => sum + s * s / (after.n[i] - 1), 0));
  const midpointErrorUs = Math.abs(correctionUs - opticalDelayUs) + 500 * (afterPx + 2 * midpointSePx) / speedPxPerMs;
  return { opticalDelayUs, timingUncertaintyUs: Math.ceil(Math.max(fitErrorUs, midpointErrorUs)),
    residualPx, speedPxPerMs, n, beforePx, afterPx };
}

export async function identifyResponse(json: string) {
  const evidence: Evidence = JSON.parse(json);
  const { scope, timing, motion, cameras, controller, firmware, measured } = evidence;
  if (evidence.schema !== "foveacam.optical-response.v1" || evidence.synthetic || evidence.lpfHz !== 120 ||
      scope.mode !== "triangle" || scope.riseShare !== 0.5 || scope.sweepUs * 2 !== scope.fullPeriodUs ||
      ![scope.scanHz, scope.sweepUs, scope.amplitudeDeg, scope.ledNominalHz, scope.dutyPct,
        timing.fittedPwmHzControllerTime].every(v => Number.isFinite(v) && v > 0) ||
      ![controller, firmware, measured, cameras.L, cameras.R, motion.source].every(v => typeof v === "string" && v.trim()) ||
      cameras.L === cameras.R || motion.fits.length !== 4)
    throw new Error("Expected measured 120 Hz optical-response.v1 data for both mirrors");
  const validation = evidence.midpointValidation.runs.find(r => r.source === motion.source &&
    r.gainDb === motion.gainDb && r.scanHz === scope.scanHz && r.saturated === false);
  if (validation?.results.length !== 4) throw new Error("Missing unsaturated midpoint checks");
  const correctionUs = timing.scan_exposure_delay_us;
  function fit(side: Side, axis: Axis) {
    const matches = (channel: Channel) => channel.eye === side && channel.axis === axis;
    const trace = motion.fits.find(matches), midpoint = validation!.results.find(matches);
    if (!trace || !midpoint) throw new Error("Missing " + side + " " + axis + " observations");
    return fitAxis(trace.samples, scope.sweepUs, correctionUs, midpoint.uncorrected, midpoint.corrected);
  }
  const eye = (side: Side) => ({ side, cameraSerial: cameras[side], x: fit(side, "X"), y: fit(side, "Y") });
  const eyes = { L: eye("L"), R: eye("R") };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  const sourceHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  return { schema: "fovea.mirror-dynamics-draft/v1", status: "draft", lpfHz: 120, controllerSerial: controller,
    firmware, measured, source: motion.source, sourceHash, scope, correctionUs,
    uncertaintyMethod: "Maximum of arm-fit 2 SE and held-out midpoint discrepancy plus 2 SE under independent sampling",
    fittedPwmHz: timing.fittedPwmHzControllerTime, eyes } as const;
}

export type OpticalDraft = Awaited<ReturnType<typeof identifyResponse>>;
