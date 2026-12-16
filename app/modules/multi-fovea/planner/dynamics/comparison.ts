// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Pos } from "@lib/controller-codec";
import type { MirrorAxisModel } from "@lib/mirror-dynamics";
import { reference, response, solvePeriodicMotion, type PeriodicMotionInput } from "./solver";

const tau = 2 * Math.PI;

// For a piecewise linear command the second derivative is a train of slope
// changes. Integrating its Fourier coefficients twice preserves nonuniform knots.
function baseline(input: PeriodicMotionInput, side: "left" | "right", axis: keyof Pos,
                  model: MirrorAxisModel, triggerDelayUs: number, times: number[]) {
  const { samples, periodUs } = input;
  const points = samples.filter(s => s.tOffsetUs < periodUs);
  const value = (i: number) => points[i].angles[side][axis];
  let mean = 0;
  const slopes = points.map(({ tOffsetUs }, i) => {
    const dt = (points[i+1]?.tOffsetUs ?? periodUs) - tOffsetUs;
    const next = value((i+1) % points.length);
    mean += (value(i) + next) * dt / (2 * periodUs);
    return (next - value(i)) / dt;
  });
  const output = new Float64Array(times.length).fill(mean);
  for (let n = 1; n * 1e6 / periodUs <= 2000; n++) {
    const omega = tau * n / periodUs;
    let c = 0, s = 0;
    for (let i = 0; i < points.length; i++) {
      const delta = slopes[i] - slopes.at(i - 1)!;
      const phase = omega * points[i].tOffsetUs;
      c += delta * Math.cos(phase);
      s += delta * Math.sin(phase);
    }
    const { re, im } = response(n * 1e6 / periodUs, model.resonanceHz, model.q, model.delayUs);
    const scale = -2 / (periodUs * omega * omega);
    const a = scale * (c * re + s * im), b = scale * (s * re - c * im);
    for (let i = 0; i < times.length; i++) {
      const phase = omega * (times[i] + triggerDelayUs);
      output[i] += a * Math.cos(phase) + b * Math.sin(phase);
    }
  }
  return output;
}

export function compareMotion(input: PeriodicMotionInput, triggerDelayUs: number) {
  const { samples, ...result } = solvePeriodicMotion(input);
  const times = samples.slice(0, -1).map(p => p.tOffsetUs);
  function eyeComparison(eye: "L" | "R", side: "left" | "right") {
    const model = input.models[eye];
    const x = baseline(input, side, "x", model.x, triggerDelayUs, times);
    const y = baseline(input, side, "y", model.y, triggerDelayUs, times);
    const desired = reference(input, side, times);
    const windows = input.windows.filter(w => w.cameras.includes(eye));
    const exposed = times.flatMap((t, i) => windows.some(w =>
      (t - w.tOffsetUs + input.periodUs) % input.periodUs < w.pulseUs) ? [i] : []);
    function errors(prediction: (i: number) => Pos) {
      if (!exposed.length) return null;
      let sum = 0, peakRad = 0;
      for (const i of exposed) {
        const p = prediction(i), q = desired[i];
        const error = Math.hypot(p.x - q.x, p.y - q.y);
        peakRad = Math.max(peakRad, error);
        sum += error ** 2;
      }
      return { rmsRad: Math.sqrt(sum / exposed.length), peakRad };
    }
    return {
      baseline: errors(i => ({ x: x[i], y: y[i] })),
      candidate: errors(i => samples[i].predictedAngles[side]),
    };
  }
  const nominal = { L: eyeComparison("L", "left"), R: eyeComparison("R", "right") };
  const stride = Math.ceil(samples.length / 128);
  const preview = samples.filter((_, i) => i % stride === 0 || i === samples.length - 1)
    .map(({ predictedAngles }) => ({ L: input.A2V.L(predictedAngles.left), R: input.A2V.R(predictedAngles.right) }));
  return { ...result, nominal, preview };
}
