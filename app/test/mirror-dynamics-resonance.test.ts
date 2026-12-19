// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { aliased, fitLadder, fitStreak, ladderAmplitudeV, ladderShape, pulseStep, streakModel, type LadderTone } from "@modules/calibrate-dynamics/resonance";

/** The rig's still dot along a profile: a tight core and a halo, unit sum. */
function dot(n: number) {
  const out = new Float64Array(n), mid = (n - 1) / 2;
  for (let i = 0; i < n; i++) {
    const x = i - mid;
    out[i] = 0.6 * Math.exp(-x * x / (2 * 2.6 ** 2)) + 0.4 * Math.exp(-x * x / (2 * 7 ** 2)) / (7 / 2.6);
  }
  const sum = out.reduce((a, b) => a + b, 0);
  return out.map(v => v / sum);
}

let seed = 7;
const noise = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32 - 0.5; };

describe("resonance ladder", () => {
  it("reads a streak's amplitude at a 1 kHz LED, aliased tones included: within 6 % at 1 px, 3.5 % from 3 px", () => {
    const n = 121, d = dot(n), clockHz = 1000, pulses = 20;
    // 333.3 Hz: the LED samples three tone phases only; 250 Hz: four.
    for (const hz of [200, 250, 316, 333.3333, 345]) for (const a of [1, 3, 8]) for (const phase of [0.3, 1.7, 4]) {
      const truth = streakModel(d, n, pulses, pulseStep(hz, clockHz), 0.4, a, phase);
      const profile = truth.map(v => 2000 * v + 30 + 2 * noise());
      const read = fitStreak(profile, d, pulses, pulseStep(hz, clockHz), 40);
      expect(Math.abs(read.amplitudePx / a - 1), `${hz} Hz ${a} px φ ${phase}`).toBeLessThan(a < 3 ? 0.06 : 0.035);
    }
  });

  it("names the LED rates that alias a tone: two pulse phases or one", () => {
    expect(aliased(500, 1000)).toBe(true);
    expect(aliased(330, 1000)).toBe(false);
    expect(aliased(300, 600)).toBe(true);
    expect(aliased(200, 200)).toBe(true);
  });

  it("flies 0.9 of the planner's acceleration cap, at most 2 V, inside the aim limit", () => {
    expect(ladderAmplitudeV(328, 0, 20)).toBeCloseTo(1.36, 2);
    expect(ladderAmplitudeV(200, 0, 20)).toBe(2);
    expect(ladderAmplitudeV(328, 19.5, 20)).toBeCloseTo(0.48, 2);
  });

  it("recovers a known f₀ within 0.2 % and Q within 5 % from a noisy ladder", () => {
    for (const [f0, q, g] of [[316.4, 31.8, 30], [328.4, 31.1, 30], [300, 12, 40]]) {
      const tones: LadderTone[] = [];
      const fly = (hz: number, fine: boolean) => {
        const ampV = ladderAmplitudeV(hz, 0, 20), px = g * ladderShape(hz, f0, q) * ampV;
        tones.push({ hz, ampV, amplitudePx: px * (1 + 0.02 * noise()), sdPx: 0.02 * px, frames: 5, state: "ok", fine });
      };
      for (let hz = 200; hz <= 340; hz += 10) fly(hz, false);
      const peak = Math.round(f0 / 10) * 10;
      for (let hz = peak - 15; hz <= peak + 15; hz += 2) fly(hz, true);
      const fit = fitLadder(tones);
      expect(Math.abs(fit.resonanceHz.value / f0 - 1), `${f0}`).toBeLessThan(0.002);
      expect(Math.abs(fit.q.value / q - 1), `${q}`).toBeLessThan(0.05);
      expect(fit.resonanceHz.min).toBeLessThanOrEqual(f0 * 1.0005);
      expect(fit.resonanceHz.max).toBeGreaterThanOrEqual(f0 * 0.9995);
      expect(fit.qEdge).toBe(false);
    }
  });
});
