// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { aliased, coarsePeak, fineTones, fitLadder, fitStreak, LADDER, ladderAmplitudeV, ladderBoundPx, ladderShape, pulseStep, STREAK_FLOOR_PX,
  streakModel, toneOfReads, type LadderTone, type StreakRead } from "@modules/calibrate-dynamics/resonance";
import rigLadders from "./fixtures/mirror-dynamics-ladders-s20.json";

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

/** Rig ladders of run 11 (FR1, FR3, FR4): [hz, command V, median px, standard error px, fine]. */
const RIG = rigLadders as Record<string, [number, number, number | null, number | null, 0 | 1][]>;
/** A saved tone as the per-frame rules now read it: zero spread is a pin, a read at zero a bound. */
const replay = (rows: (typeof RIG)[string]): LadderTone[] => rows.map(([hz, ampV, px, sd, fine]) => ({
  hz, ampV, amplitudePx: px, sdPx: sd, frames: 5, fine: fine === 1,
  state: px === null ? "lost" : sd === 0 || px < STREAK_FLOOR_PX ? "pinned" : px < 1 ? "faint" : "ok" }));

describe("resonance ladder robustness", () => {
  const read = (amplitudePx: number, bound = false): StreakRead => ({ amplitudePx, centre: 0, residual: 0.01, bound });

  it("never counts a bound read, calls zero spread a pin and disagreeing frames unsteady", () => {
    expect(toneOfReads([read(4.1), read(4.0), read(53, true), read(3.9), read(4.05)])).toMatchObject({ state: "ok", frames: 4 });
    expect(toneOfReads([read(53, true), read(53, true), read(53, true), read(4)]).state).toBe("pinned");
    expect(toneOfReads([read(53), read(53), read(53)]).state).toBe("pinned");
    expect(toneOfReads([read(2.3), read(0.1, true), read(0.1, true), read(0.1, true)]).state).toBe("pinned");
    expect(toneOfReads([read(2), read(4), read(6), read(2.5), read(5)]).state).toBe("unsteady");
    expect(toneOfReads([]).state).toBe("lost");
  });

  it("bounds a streak by its command, the Axes scale and a plausible Q: the rig's 53 px read at 300 Hz is out of reach", () => {
    expect(ladderBoundPx(300, 1.62, 30)).toBeLessThan(53);
    expect(ladderBoundPx(317, 1.45, 31)).toBeGreaterThan(8.76 * 1.5);
  });

  it("reads a streak seeded from a wrong amplitude as well as a blind search, without pinning at the bound", () => {
    const n = 113, d = dot(n).map(v => v / 20), clockHz = 1000, pulses = 20;
    for (const hz of [250, 300, 316]) for (const a of [2.3, 4]) for (const phase of [0.3, 4]) for (const off of [0.6, 1.6]) {
      const truth = streakModel(d, n, pulses, pulseStep(hz, clockHz), 0.4, a, phase);
      const profile = truth.map(v => 2000 * v + 3 + 0.5 * noise());
      const blind = fitStreak(profile, d, pulses, pulseStep(hz, clockHz), 53);
      const seeded = fitStreak(profile, d, pulses, pulseStep(hz, clockHz), 53, { amplitudePx: off * a, residual: blind.residual });
      expect(blind.bound, `${hz} ${a} ${phase}`).toBe(false);
      expect(Math.abs(seeded.amplitudePx / a - 1), `${hz} Hz ${a} px φ ${phase} seed ×${off}`).toBeLessThan(0.05);
    }
  });

  it("finds the coarse peak by a smooth fit, so a rig ladder's pinned 300 Hz tone no longer steers the fine tones", () => {
    for (const key of ["fr1Rx", "fr1Ry", "fr4Ry"]) {
      const coarse = replay(RIG[key]).filter(t => !t.fine);
      const peak = coarsePeak(coarse)!;
      expect(Math.abs(peak - 328), key).toBeLessThan(5);
    }
    // A smooth peak, not the largest sample: one inflated tone moves it little.
    const tones: LadderTone[] = LADDER.coarseHz.map(hz => {
      const ampV = ladderAmplitudeV(hz, 0, 20), px = 30 * ladderShape(hz, 328.4, 31) * ampV * (hz === 300 ? 1.6 : 1);
      return { hz, ampV, amplitudePx: px, sdPx: 0.02 * px, frames: 5, state: "ok", fine: false };
    });
    expect(Math.abs(coarsePeak(tones)! - 328.4)).toBeLessThan(4);
  });

  it("fails a ladder whose fine tones miss f₀ or whose χ² is no resonance's: the rig's broken R ladders", () => {
    for (const key of ["fr1Rx", "fr1Ry", "fr4Ry"]) {
      const fit = fitLadder(replay(RIG[key]));
      expect(fit.failed, key).toMatch(/straddle|χ²/);
    }
    for (const key of ["fr3Lx", "fr3Ly", "fr3Rx", "fr3Ry", "fr1Ly"]) expect(fitLadder(replay(RIG[key])).failed, key).toBeNull();
  });

  it("fits f₀ and Q continuously, each axis its own interval", () => {
    const fits = [[316.4, 31.8], [316.5, 30.1], [328.4, 31.1]].map(([f0, q]) => {
      const tones: LadderTone[] = [];
      for (const hz of [...LADDER.coarseHz, ...fineTones(Math.round(f0))]) {
        const ampV = ladderAmplitudeV(hz, 0, 20), px = 30 * ladderShape(hz, f0, q) * ampV;
        tones.push({ hz, ampV, amplitudePx: px * (1 + 0.01 * noise()), sdPx: 0.02 * px, frames: 5, state: "ok", fine: hz % 10 !== 0 });
      }
      return fitLadder(tones);
    });
    expect(fits[0].q.value).not.toBeCloseTo(fits[1].q.value, 1);
    expect(fits.map(f => f.q.min).every((v, i, all) => all.indexOf(v) === i)).toBe(true);
    for (const [i, q] of [31.8, 30.1, 31.1].entries()) expect(Math.abs(fits[i].q.value / q - 1)).toBeLessThan(0.03);
  });
});
