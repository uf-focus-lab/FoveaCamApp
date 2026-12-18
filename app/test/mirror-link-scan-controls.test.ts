// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCAN_PROFILE } from '@modules/mirror-link/contract';
import { readPreferences } from '@modules/mirror-link/preferences';
import { normalizeScanProfile, SCAN_HZ_DIGITS, sweepUs } from '@modules/mirror-link/scan';
import { eyeScanPlan } from '@modules/mirror-link/scan-program';
import { clampScanProfileHz, defaultZigzagBatchRows, nearestBatchRows, scanFrequency, scanFrequencyPatch, scanFrequencyRange, scanMaxHz, rasterMaxHz, zigzagCadenceWarning } from '@modules/mirror-link/scan-controls';

describe('scan frequency', () => {
  it('edits and reads named frequency at hundredth-hertz precision', () => {
    const patch = scanFrequencyPatch(DEFAULT_SCAN_PROFILE, 23.456789);
    expect(patch).toEqual({ scan_hz: 23.46 });
    expect(scanFrequency({ ...DEFAULT_SCAN_PROFILE, ...patch }).toFixed(SCAN_HZ_DIGITS)).toBe('23.46');
    expect(scanFrequency(DEFAULT_SCAN_PROFILE).toFixed(SCAN_HZ_DIGITS)).toBe('50.00');
    expect(scanFrequencyPatch(DEFAULT_SCAN_PROFILE, 1.005)).toEqual({ scan_hz: 1.01 });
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

  it.each([['ellipse', 60, 119.99], ['sawtooth', 47.237, 47.23]] as const)(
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

  it('keeps the sawtooth period longer than its return', () => {
    const profile = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'sawtooth' as const, saw_return_us: 4_000, scan_hz: 1000 };
    const capped = clampScanProfileHz(profile, 2000);
    expect(sweepUs(capped.scan_hz)).toBeGreaterThan(profile.saw_return_us);
    expect(() => eyeScanPlan(capped)).not.toThrow();
  });
});

it('offers row-rate exposure and skips short tails that violate sensor cadence', () => {
  const p = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'zigzag' as const, zigzag_rows: 256,
    zigzag_row_duration_us: 5120, zigzag_row_blank_us: 2464, zigzag_flyback_blank_us: 22571,
    zigzag_period_us: 1964075, zigzag_batch_rows: 32 };
  expect(defaultZigzagBatchRows(p, 162.88)).toBe(1);
  expect(defaultZigzagBatchRows(p, rasterMaxHz(162.88, 123.22))).toBe(2);
  expect(rasterMaxHz(120, 0)).toBe(120);
  expect(rasterMaxHz(120, 162.88)).toBe(120);
  expect(nearestBatchRows(p, 3, 120)).toBe(4);
  expect(nearestBatchRows(p, 17, 162.88, true)).toBe(16);
  const plan = eyeScanPlan(p);
  expect(plan.periodUs).toBe(1964075);
  expect(plan.windows[0]).toEqual({ tOffsetUs: 0, pulseUs: 32 * 7584 - 2464 });
  expect(plan.windows[7]!.tOffsetUs - plan.windows[0]!.tOffsetUs).toBe(7*242688);
});
