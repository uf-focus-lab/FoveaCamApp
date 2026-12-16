// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { frequencyBlocks, frequencyVisit, VISITS_PER_BLOCK, type FrequencyBlock } from "@modules/calibrate-dynamics/frequency-plan";
import { estimateResponse, type ResponseObservation } from "@modules/calibrate-dynamics/response";
import type { LiveEye, LiveSettings } from "@modules/calibrate-dynamics/live-plan";
import type { VisitStatus, VisitTransport } from "@orchestrator/visit-controller";

const settings: LiveSettings = { hz: 1000, dutyPct: 1, thresholdPct: 12, amplitudeV: 2, gainDb: 0 };
const optical = {
  L: { x: { image: [-34, 10], delay: 2600, slope: 0.35 }, y: { image: [13, 28], delay: 2100, slope: 0.55 } },
  R: { x: { image: [29, 7], delay: 3020, slope: 0.25 }, y: { image: [-8, -31], delay: 2820, slope: 0.42 } },
};
const pwmHz = settings.hz + 0.051;
const tau = 2 * Math.PI;

// Simulate a bandwidth-limited mirror. Numerically project the triangle's
// harmonics from its time-domain waveform and pass the components below 40 Hz.
function triangleCoefficient(harmonic: number) {
  const n = 1024;
  let dot = 0;
  for (let i = 0; i < n; i++) {
    const phase = tau * i / n;
    dot += (2 / Math.PI) * Math.asin(Math.sin(phase)) * Math.sin(harmonic * phase);
  }
  return 2 * dot / n;
}

const triangleTerms = [1, 3].map(n => ({ n, gain: triangleCoefficient(n) }));
const imageGain = (hz: number) => 1 - 0.006 * hz;

function position(eye: LiveEye, block: FrequencyBlock, elapsedUs: number, knotUs: number) {
  const direction = block.angleDeg * Math.PI / 180;
  const hold = Math.PI * block.frequencyHz * knotUs / 1e6;
  const terms = block.waveform === "triangle" ? triangleTerms : [{ n: 1, gain: (Math.sin(hold) / hold) ** 2 }];
  const view = eye === "L" ? [580, 400] : [700, 505];
  for (const { n, gain } of terms) {
    const hz = n * block.frequencyHz;
    for (const axis of ["x", "y"] as const) {
      const column = optical[eye][axis];
      const lagUs = column.delay + column.slope * hz ** 2;
      const component = axis === "x" ? Math.cos(direction) : Math.sin(direction);
      const signal = component * gain * block.amplitudeV * imageGain(hz) * Math.sin(tau * hz * (elapsedUs - lagUs) / 1e6);
      for (let i = 0; i < view.length; i++) view[i] += signal * column.image[i];
    }
  }
  return { x: view[0], y: view[1] };
}

function syntheticRun(blocks: FrequencyBlock[]) {
  const camera = { minPulseUs: 4, maxPulseUs: 1e6, readoutUs: 8250, maxFps: 120, guardUs: 750 };
  const limits = { maxMarkers: 8, maxSamples: 512, maxDurationUs: 1e6 } as VisitStatus;
  const link = { bias: 90, dv: 75 } as VisitTransport;
  const pulseOriginUs = 393;
  const periodUs = 1e6 / pwmHz;
  const halfFlashUs = periodUs * settings.dutyPct / 200;
  const rows: ResponseObservation[] = [];
  const knots: number[] = [];
  let startUs = 9_210_000_000;
  for (const [block, plan] of blocks.entries()) {
    for (let i = 0; i < VISITS_PER_BLOCK; i++) {
      const visit = frequencyVisit(plan, block * VISITS_PER_BLOCK + i, startUs, settings, { L: camera, R: camera }, limits, link);
      const knotUs = visit.motion.samples[1].tOffsetUs;
      knots[block] = knotUs;
      for (const marker of visit.schedule.markers) {
        for (const eye of ["L", "R"] as const) {
          const riseUs = startUs + marker.tOffsetUs + (eye === "L" ? 14 : 18);
          const fallUs = riseUs + marker.pulseUs + 8;
          const nearestCycle = Math.round(((riseUs + fallUs) / 2 - pulseOriginUs) / periodUs);
          const pulseUs = pulseOriginUs + nearestCycle * periodUs;
          const lit = pulseUs + halfFlashUs > riseUs && pulseUs - halfFlashUs < fallUs;
          const ideal = position(eye, plan, pulseUs - startUs, knotUs);
          const spot = lit ? { x: ideal.x + 0.02 * Math.sin(nearestCycle), y: ideal.y + 0.02 * Math.cos(nearestCycle), peak: 1600 } : undefined;
          rows.push({ block, eye, visit: visit.visit, startUs, riseUs, fallUs, spot });
        }
      }
      startUs = visit.schedule.endUs + 51_163 + (i * 8147) % 7253;
    }
  }
  return { rows, knots };
}

it("recovers optical lag, inversion and XY coupling and predicts held-out diagonals and triangles from timed flashes", () => {
  const blocks = frequencyBlocks(settings.amplitudeV);
  const { rows, knots } = syntheticRun(blocks);
  const result = estimateResponse(blocks, rows, settings);
  expect(result.issues).toEqual([]);
  expect(result.clocks).toHaveLength(blocks.length);
  for (const { clock } of result.clocks) expect(Math.abs(clock.hz - pwmHz)).toBeLessThan(0.07);

  expect(result.channels.map(c => c.eye + c.axis)).toEqual(["Lx", "Ly", "Rx", "Ry"]);
  for (const channel of result.channels) {
    const model = optical[channel.eye][channel.axis];
    expect(Math.abs(channel.interceptUs - model.delay)).toBeLessThan(80);
    expect(Math.abs(channel.slopeUsPerHz2 - model.slope)).toBeLessThan(0.075);
    expect(channel.points.map(p => p.frequencyHz)).toEqual([5, 10, 20, 30, 40]);
    for (const point of channel.points) {
      const knownDelay = model.delay + model.slope * point.frequencyHz ** 2;
      expect(Math.abs(point.delayUs - knownDelay)).toBeLessThan(80);
      const inPhase = imageGain(point.frequencyHz) * Math.cos(tau * point.frequencyHz * knownDelay / 1e6);
      expect(Math.abs(point.x.sin - inPhase * model.image[0])).toBeLessThan(0.35);
      expect(Math.abs(point.y.sin - inPhase * model.image[1])).toBeLessThan(0.35);
    }
  }

  const heldOut = result.traces.filter(t => t.heldOut);
  expect(heldOut.filter(t => blocks[t.block].waveform === "triangle")).toHaveLength(8);
  expect(heldOut.filter(t => blocks[t.block].waveform === "sine")).toHaveLength(20);
  for (const trace of heldOut) {
    expect(trace.measured.length).toBeGreaterThan(16);
    expect(trace.predicted).toHaveLength(101);
    expect(trace.rmsPx).toBeLessThan(0.3);
    for (const { ms, x, y } of trace.predicted) {
      const ideal = position(trace.eye, blocks[trace.block], ms * 1000, knots[trace.block]);
      expect(Math.hypot(x - ideal.x, y - ideal.y)).toBeLessThan(0.65);
    }
  }
});
