// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { swingProfile, swingPulseFit } from "../modules/calibrate-dynamics/procedure";

// Real swings from rig run 9: one whole-period swing per Pattern attempt, the
// LED locked at 18 pulses per sweep period, with the amplitude and dot pitch
// the second-moment read gave on the rig and the pulse clock of that attempt.
const dir = new URL("./fixtures/swing/", import.meta.url);
type Frame = { file: string; attempt: string; eye: string; width: number; height: number; max: number; pulses: number;
  reportedAmplitudePx: number; reportedPitchHz: number; clockHz: number; fittedAmplitudePx: number };
const { frames } = JSON.parse(readFileSync(new URL("frames.json", dir), "utf8")) as { frames: Frame[] };

function read(frame: Frame) {
  const bytes = gunzipSync(readFileSync(new URL(frame.file, dir)));
  const pixels = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  const border: number[] = [];
  for (let x = 0; x < frame.width; x++) border.push(pixels[x], pixels[(frame.height - 1) * frame.width + x]);
  border.sort((a, b) => a - b);
  const background = border[border.length >> 1];
  let sum = 0, sx = 0, sy = 0, sxx = 0;
  for (let y = 0; y < frame.height; y++) for (let x = 0; x < frame.width; x++) {
    const w = Math.max(0, pixels[y * frame.width + x] - background);
    sum += w; sx += w * x; sy += w * y; sxx += w * x * x;
  }
  const center = { x: sx / sum, y: sy / sum };
  return { raster: { width: frame.width, height: frame.height, max: frame.max, pixels }, background, center,
    spreadAmplitude: Math.sqrt(2 * (sxx / sum - center.x * center.x)) };
}

describe("Swing amplitude on real swing frames", () => {
  const results = frames.map(frame => {
    const { raster, background, center, spreadAmplitude } = read(frame);
    const profile = swingProfile(raster, center, { x: 1, y: 0 }, frame.width / 2 - 2, 40, background);
    const fit = swingPulseFit(profile, frame.pulses, { center: 0, amplitude: spreadAmplitude, sigma: 5 });
    // The dots are timed on the swing's sinusoid: the pitch scales with its amplitude.
    const pitchErrorPct = 100 * (frame.reportedPitchHz * fit.amplitudePx / frame.reportedAmplitudePx / frame.clockHz - 1);
    return { frame, fit, pitchErrorPct, reportedErrorPct: 100 * (frame.reportedPitchHz / frame.clockHz - 1) };
  });

  it("fits every swing on the locked pulse grid", () => {
    for (const { frame, fit } of results) {
      expect(fit.residual, frame.file).toBeLessThan(0.15);
      expect(fit.amplitudePx / frame.fittedAmplitudePx - 1, frame.file).toBeCloseTo(0, 2);
    }
  });

  it("reads the dot pitch within 0.3 % in mean and spread where the second moment did not", () => {
    const stats = (values: number[]) => {
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      return { mean, sd: Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1)) };
    };
    const fitted = stats(results.map(r => r.pitchErrorPct)), reported = stats(results.map(r => r.reportedErrorPct));
    expect(reported.sd).toBeGreaterThan(0.9);
    expect(Math.abs(fitted.mean)).toBeLessThan(0.3);
    expect(fitted.sd).toBeLessThan(0.3);
  });
});
