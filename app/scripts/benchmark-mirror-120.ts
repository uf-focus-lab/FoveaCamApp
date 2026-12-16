// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { compareMotion } from "../modules/multi-fovea/planner/dynamics/comparison";
import { recordedPeriodicInput } from "../test/helpers/periodic-motion";
import { simulatePeriodicWire } from "../test/helpers/periodic-wire";

const input = recordedPeriodicInput();
const delayUs = 5350;
const degree = (radians: number) => radians * 180 / Math.PI;
const { nominal, peakVolts, peakSlewVoltsPerMs } = compareMotion(input, delayUs);
const timing = [100, 150, 188, 200].map(timingUncertaintyUs => {
  const { metrics } = compareMotion({ ...input, timingUncertaintyUs }, delayUs);
  return { timingUncertaintyUs, leftPeakDeg: degree(metrics.L.shiftedPeakRad),
    rightPeakDeg: degree(metrics.R.shiftedPeakRad) };
});
const wire = await simulatePeriodicWire();
console.log(JSON.stringify({
  source: "Recorded three-target tour, illustrative 120 Hz plant, offline only",
  periodUs: input.periodUs, delayUs, nominal, peakVolts, peakSlewVoltsPerMs, timing,
  wire: {
    maxSlewVoltsPerMs: wire.maxSlew, peakReplayDifferenceDeg: degree(wire.maxPredictionError),
    coldStartDeg: degree(wire.startup[0]), afterPrimingDeg: degree(wire.startup[1]),
    handoffTravelDeg: degree(wire.maxTravelAtBoundary), worstHoldTravelDeg: degree(wire.maxTravelAfterHold),
    gaps: wire.gaps.map(g => ({ startUs: g.startUs, travelDeg: degree(g.drift),
      coldStartDeg: degree(g.startup[0]), afterPrimingDeg: degree(g.startup[1]) })),
  },
}, null, 2));
