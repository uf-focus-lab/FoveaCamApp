// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from '@modules/mirror-link/contract';
import { buildEyeScan } from '@modules/mirror-link/independent-scan';
import { ellipseFourier, fourierOffset } from '@modules/mirror-link/periodic';
import { readPreferences } from '@modules/mirror-link/preferences';
import { normalizeScanPhase, phaseShiftUs, SCAN_HZ_DIGITS, SCAN_PHASE_RANGE, sweepUs } from '@modules/mirror-link/scan';
import { clampScanProfileHz, phaseDialAngle, reverseScanPatch, scanFrequency, scanFrequencyPatch, scanFrequencyRange, scanMaxHz } from '@modules/mirror-link/scan-controls';

describe('schedule phase dial', () => {
  it('uses twelve o’clock for zero and increases clockwise', () => {
    expect(phaseDialAngle(0, -1)).toBe(0);
    expect(phaseDialAngle(1, 0)).toBe(Math.PI / 2);
    expect(phaseDialAngle(0, 1)).toBe(Math.PI);
    expect(phaseDialAngle(-1, 0)).toBe(3 * Math.PI / 2);
  });

  it('crosses zero in both directions without a discontinuity in the circular schedule', () => {
    const t = .02;
    const before = phaseDialAngle(-Math.sin(t), -Math.cos(t));
    const after = phaseDialAngle(Math.sin(t), -Math.cos(t));
    expect(before).toBeCloseTo(SCAN_PHASE_RANGE.max - t);
    expect(after).toBeCloseTo(t);
    expect(normalizeScanPhase(after - before)).toBeCloseTo(2 * t);
    expect(normalizeScanPhase(before - after)).toBeCloseTo(SCAN_PHASE_RANGE.max - 2 * t);

    const period = 100_000;
    const difference = (phaseShiftUs(period, after) - phaseShiftUs(period, before) + period) % period;
    expect(difference).toBeCloseTo(2 * Math.round(period * t / SCAN_PHASE_RANGE.max));
  });
});

describe('scan frequency', () => {
  it('edits and reads named frequency at hundredth-hertz precision', () => {
    const patch = scanFrequencyPatch(DEFAULT_SCAN_PROFILE, 23.456789);
    expect(patch).toEqual({ scan_hz: 23.46 });
    expect(scanFrequency({ ...DEFAULT_SCAN_PROFILE, ...patch }).toFixed(SCAN_HZ_DIGITS)).toBe('23.46');
    expect(scanFrequency(DEFAULT_SCAN_PROFILE).toFixed(SCAN_HZ_DIGITS)).toBe('50.00');
    expect(scanFrequencyPatch(DEFAULT_SCAN_PROFILE, 1.005)).toEqual({ scan_hz: 1.01 });
  });

  it.each([.51, 77.63, 99.99])('converts a %s Hz Fourier edit to an executable period', hz => {
    const profile = { ...DEFAULT_SCAN_PROFILE, scan_fourier: ellipseFourier(10_007, 0, .5, 1) };
    const patch = scanFrequencyPatch(profile, hz + .0001);
    expect(patch.scan_fourier?.periodUs).toBe(Math.round(1e6 / hz));
    expect(scanFrequency({ ...profile, ...patch })).toBe(hz);
    expect(profile.scan_fourier.periodUs).toBe(10_007);
  });

  it('uses the slower camera when linked and each camera independently when split', () => {
    const limits = { L: 120, R: 47.237 };
    for (const side of ['L', 'R'] as const) {
      const linked = scanMaxHz(limits, true, side);
      expect(scanFrequencyRange(DEFAULT_SCAN_PROFILE, linked).max).toBe(47.23);
    }
    expect(scanFrequencyRange(DEFAULT_SCAN_PROFILE, scanMaxHz(limits, false, 'L')).max).toBe(119.99);
    expect(scanFrequencyPatch(DEFAULT_SCAN_PROFILE, DEFAULT_SCAN_PROFILE.scan_hz, limits.R)).toEqual({ scan_hz: 47.23 });
  });

  it('falls back to the known linked eye or the previous safe maximum', () => {
    expect(scanMaxHz({ L: NaN, R: 120 }, true, 'L')).toBe(120);
    expect(scanMaxHz({ L: 60, R: null }, true, 'R')).toBe(60);
    expect(scanMaxHz({ L: Infinity, R: 120 }, false, 'L')).toBeNull();
    expect(scanFrequencyRange(DEFAULT_SCAN_PROFILE, null).max).toBe(100);
  });

  it.each([['ellipse', 60, 60], ['triangle', 120, 119.99], ['sawtooth', 47.237, 47.23]] as const)(
    'keeps the %s executable sweep within %s fps', (scan_mode, maxHz, expected) => {
      const profile = { ...DEFAULT_SCAN_PROFILE, scan_mode, scan_hz: 250 };
      const capped = clampScanProfileHz(profile, maxHz);
      expect(capped.scan_hz).toBe(expected);
      expect(1e6 / sweepUs(capped.scan_hz)).toBeLessThanOrEqual(maxHz);
      expect(clampScanProfileHz(capped, maxHz)).toBe(capped);
    },
  );

  it('keeps a capped Fourier readout within its slider range without requantizing the authored period', () => {
    const profile = { ...DEFAULT_SCAN_PROFILE, scan_fourier: ellipseFourier(8_000, 0, .5, 1) };
    const capped = clampScanProfileHz(profile, 59.999);
    const range = scanFrequencyRange(capped, 59.999);
    expect(capped.scan_fourier?.periodUs).toBe(16_667);
    expect(range.max).toBe(59.99);
    expect(scanFrequency(capped, range)).toBe(range.max);
    expect(clampScanProfileHz(capped, 59.999)).toBe(capped);
    expect(scanFrequencyPatch(profile, 120, 120).scan_fourier?.periodUs).toBe(8_334);
    expect(readPreferences({ scan_hz: 118.2, scan_fourier: profile.scan_fourier }).scan_profiles?.L)
      .toMatchObject({ scan_hz: 118.2, scan_fourier: profile.scan_fourier });
  });

  it('puts the shortest safe Fourier period at the slider endpoint and keeps fine edits responsive', () => {
    const profile = { ...DEFAULT_SCAN_PROFILE, scan_fourier: ellipseFourier(2_000, 0, .5, 1) };
    const range = scanFrequencyRange(profile, 600);
    expect(range.max).toBe(599.88);
    const endpoint = { ...profile, ...scanFrequencyPatch(profile, range.max, 600) };
    expect(endpoint.scan_fourier?.periodUs).toBe(1_667);
    expect(scanFrequency(endpoint, range)).toBe(range.max);
    expect(scanFrequencyPatch(endpoint, range.max - .01, 600).scan_fourier?.periodUs).toBe(1_668);
    expect(scanFrequencyPatch(profile, 159.99, 600).scan_fourier?.periodUs).toBe(6_250);
  });
});

describe('reverse scan action', () => {
  it('half-turns a saved triangle direction while preserving its exposure and flip assignments', () => {
    const profile = readPreferences({ scan_mode: 'triangle', scan_axis_deg: 31.5, scan_invert: true }).scan_profiles!.L;
    const reversed = { ...profile, ...reverseScanPatch(profile) };
    const volts = (offset: { x: number; y: number }) => ({ left: offset, right: offset });
    const before = buildEyeScan('L', profile, volts);
    const after = buildEyeScan('L', reversed, volts);
    expect(reversed.scan_axis_deg).toBe(-148.5);
    expect(reversed.scan_invert).toBe(true);
    expect(after.spec.samples[0]!.left.x).toBeCloseTo(-before.spec.samples[0]!.left.x);
    expect(after.spec.samples[0]!.left.y).toBeCloseTo(-before.spec.samples[0]!.left.y);
    expect(after.spec.markers).toEqual(before.spec.markers);
    expect(after.flips).toEqual(before.flips);
    expect({ ...reversed, ...reverseScanPatch(reversed) }).toEqual(profile);
  });

  it('rotates an authored Fourier path including its DC offset', () => {
    const shape = { ...ellipseFourier(18_219, 23, .85, .7), dc: { x: .004, y: -.002 } };
    const profile: ScanProfile = { ...DEFAULT_SCAN_PROFILE, scan_fourier: shape };
    const reversed = { ...profile, ...reverseScanPatch(profile) };
    const before = fourierOffset(shape, .12);
    const after = fourierOffset(reversed.scan_fourier!, .12);
    expect(after).toEqual({ x: -before.x, y: -before.y });
    expect(reversed.scan_fourier?.periodUs).toBe(shape.periodUs);
    expect({ ...reversed, ...reverseScanPatch(reversed) }).toEqual(profile);
  });
});
