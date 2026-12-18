// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from '@modules/mirror-link/contract';
import { buildEyeScan } from '@modules/mirror-link/independent-scan';
import { ellipseFourier, fourierOffset } from '@modules/mirror-link/periodic';
import { readPreferences } from '@modules/mirror-link/preferences';
import { normalizeScanProfile, normalizeScanPhase, phaseShiftUs, SCAN_HZ_DIGITS, SCAN_PHASE_RANGE, sweepUs } from '@modules/mirror-link/scan';
import { clampScanProfileHz, defaultZigzagBatchRows, nearestBatchRows, reverseScanPatch, scanFrequency, scanFrequencyPatch, scanFrequencyRange, scanMaxHz, rasterMaxHz, zigzagCadenceWarning } from '@modules/mirror-link/scan-controls';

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
      expect(scanFrequencyRange(DEFAULT_SCAN_PROFILE, linked).max).toBe(94.47);
    }
    expect(scanFrequencyRange(DEFAULT_SCAN_PROFILE, scanMaxHz(limits, false, 'L')).max).toBe(240);
    expect(scanFrequencyPatch(DEFAULT_SCAN_PROFILE, DEFAULT_SCAN_PROFILE.scan_hz, limits.R)).toEqual({ scan_hz: 50 });
  });

  it('falls back to the known linked eye or the previous safe maximum', () => {
    expect(scanMaxHz({ L: NaN, R: 120 }, true, 'L')).toBe(120);
    expect(scanMaxHz({ L: 60, R: null }, true, 'R')).toBe(60);
    expect(scanMaxHz({ L: Infinity, R: 120 }, false, 'L')).toBeNull();
    expect(scanFrequencyRange(DEFAULT_SCAN_PROFILE, null).max).toBe(200);
  });

  it.each([['ellipse', 60, 119.99], ['triangle', 120, 119.99], ['sawtooth', 47.237, 47.23]] as const)(
    'keeps the %s executable sweep within %s fps', (scan_mode, maxHz, expected) => {
      const profile = { ...DEFAULT_SCAN_PROFILE, scan_mode, scan_hz: 250 };
      const capped = clampScanProfileHz(profile, maxHz);
      expect(capped.scan_hz).toBe(expected);
      const cadence = 1e6 / sweepUs(capped.scan_hz) / (scan_mode === "ellipse" ? 2 : 1);
      expect(cadence).toBeLessThanOrEqual(maxHz);
      expect(clampScanProfileHz(capped, maxHz)).toBe(capped);
    },
  );

  it('preserves explicit Snake intervals across normalization, preferences, and camera limits', () => {
    const timing = {
      scan_mode: 'zigzag',
      zigzag_rows: 4,
      zigzag_row_duration_us: 1_000,
      zigzag_row_blank_us: 200,
      zigzag_flyback_blank_us: 700,
      zigzag_batch_rows: 3,
      zigzag_ambient: false,
    } as const;
    const profile = normalizeScanProfile({ ...timing, zigzag_period_us: 160_000 }, DEFAULT_SCAN_PROFILE);
    expect(profile).toMatchObject({ ...timing, zigzag_period_us: 5_500 });
    expect(clampScanProfileHz(profile, 50)).toBe(profile);
    expect(readPreferences({ scan_profiles: { L: profile } }).scan_profiles?.L).toEqual(profile);
    expect(normalizeScanProfile({ zigzag_row_blank_us: 0, zigzag_flyback_blank_us: 0 }, profile))
      .toMatchObject({ zigzag_row_blank_us: 0, zigzag_flyback_blank_us: 0, zigzag_period_us: 4_000 });
  });

  it('uses the spacing after a short final batch and handles unknown camera limits', () => {
    const profile = { ...DEFAULT_SCAN_PROFILE, zigzag_batch_rows: 3 };
    expect(zigzagCadenceWarning(profile, 25)).toContain('40.000 ms');
    expect(zigzagCadenceWarning(profile, 32)).toBeNull();
    expect(zigzagCadenceWarning(profile, null)).toBeNull();
    expect(zigzagCadenceWarning(profile, 100, true)).toContain('equal batches');
    expect(defaultZigzagBatchRows(profile, 25)).toBe(4);
    expect(defaultZigzagBatchRows(profile, 10)).toBeNull();
    expect(defaultZigzagBatchRows(profile, 100)).toBe(1);
  });

  it('migrates legacy turns and flyback to explicit integer intervals', () => {
    const prefs = readPreferences({
      scan_mode: 'zigzag',
      zigzag_period_us: 160_000,
      zigzag_blank_us: 32_000,
      zigzag_rows: 8,
      scan_profiles: { R: { zigzag_rows: 3, zigzag_period_us: 10_003, zigzag_blank_us: 1_999 } },
    });
    expect(prefs).toMatchObject({
      zigzag_row_duration_us: 14_000, zigzag_row_blank_us: 2_000, zigzag_flyback_blank_us: 32_000,
      zigzag_period_us: 160_000,
    });
    expect(prefs.scan_profiles?.L).toMatchObject({
      zigzag_row_duration_us: 14_000, zigzag_row_blank_us: 2_000, zigzag_flyback_blank_us: 32_000,
      zigzag_period_us: 160_000, zigzag_batch_rows: 0, zigzag_ambient: true,
    });
    expect(prefs.scan_profiles?.R).toMatchObject({
      zigzag_row_duration_us: 2_334, zigzag_row_blank_us: 334, zigzag_flyback_blank_us: 1_999,
      zigzag_period_us: 10_003,
    });
    expect(prefs.scan_profiles?.L).not.toHaveProperty('zigzag_blank_us');
  });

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
  it('half-turns a legacy triangle direction while preserving its exposure and flip assignments', () => {
    const profile: ScanProfile = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle', scan_axis_deg: 31.5, scan_invert: true };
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

it('offers row-rate exposure and skips short tails that violate sensor cadence', () => {
  const p = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'zigzag' as const, zigzag_rows: 256,
    zigzag_row_duration_us: 5120, zigzag_row_blank_us: 2464, zigzag_flyback_blank_us: 22571,
    zigzag_period_us: 1964075, zigzag_batch_rows: 32, snake_control_delay_us: 5350 };
  expect(defaultZigzagBatchRows(p, 162.88)).toBe(1);
  expect(defaultZigzagBatchRows(p, rasterMaxHz(162.88, 123.22))).toBe(2);
  expect(rasterMaxHz(120, 0)).toBe(120);
  expect(rasterMaxHz(120, 162.88)).toBe(120);
  expect(nearestBatchRows(p, 3, 120)).toBe(4);
  expect(nearestBatchRows(p, 17, 162.88, true)).toBe(16);
  const scan = buildEyeScan('L', p, o => ({ left: o, right: o }));
  expect(scan.spec.periodUs).toBe(1964075);
  expect(scan.spec.markers?.[0]).toMatchObject({tOffsetUs:4268,pulseUs:242388});
  expect(scan.spec.markers?.[7]?.tOffsetUs).toBe(4268+7*242688);
});
