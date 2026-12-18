// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { rasterTiming } from './raster-timing';
import type { ScanProfile } from './contract';
import { FOURIER_PERIOD_US_RANGE } from './periodic';
import { invertOffset, normalizeAxisDeg, normalizeScanHz, SCAN_HZ_DIGITS, SCAN_HZ_RANGE, sweepUs, ZIGZAG_MAX_BATCHES } from './scan';
import type { ScopePatch } from './scope-interaction';

const FOURIER_HZ_RANGE = {
  min: 1e6 / FOURIER_PERIOD_US_RANGE.max,
  max: 1e6 / FOURIER_PERIOD_US_RANGE.min,
};
const FALLBACK_SCAN_MAX_HZ = 100;
const HZ_SCALE = 10 ** SCAN_HZ_DIGITS;

function authoringRange(profile: ScanProfile) {
  return profile.scan_fourier ? FOURIER_HZ_RANGE : SCAN_HZ_RANGE;
}

function knownScanRate(hz?: number | null): number | null {
  return typeof hz === 'number' && Number.isFinite(hz) && hz > 0 ? hz : null;
}

export function scanMaxHz(limits: Record<'L' | 'R', number | null> | undefined, linked: boolean, side: 'L' | 'R'): number | null {
  const own = knownScanRate(limits?.[side]);
  if (!linked) return own;
  const other = knownScanRate(limits?.[side === 'L' ? 'R' : 'L']);
  return own === null || other === null ? own ?? other : Math.min(own, other);
}

// A free-running maximum measured at minimum exposure can exceed the
// triggered readout rate. Timed cameras instead report the programmed
// exposure rate and must be checked against their actual exposure windows.
export function rasterMaxHz(maxHz?: number | null, triggeredHz?: number | null) {
  const a = knownScanRate(maxHz), b = knownScanRate(triggeredHz);
  return a && b ? Math.min(a, b) : a ?? b;
}

function minimumCameraPeriodUs(cameraHz: number): number {
  const periodUs = Math.floor(1e6 / cameraHz);
  return 1e6 / periodUs <= cameraHz ? periodUs : periodUs + 1;
}

export function zigzagCadenceWarning(profile: ScanProfile, maxHz?: number | null, timed = false, batchRows?: number): string | null {
  const timing = rasterTiming(profile, batchRows);
  if (timed && timing.tailRows !== timing.batchRows) return 'Timed exposure requires equal batches.';
  const triggerGap = profile.zigzag_row_blank_us + (timing.batches === 1 ? profile.zigzag_flyback_blank_us : 0);
  if (triggerGap < 120) return 'Allow at least 120 µs between exposures for trigger release.';
  const cameraHz = knownScanRate(maxHz);
  if (cameraHz === null) return null;
  const required = minimumCameraPeriodUs(cameraHz);
  return timing.minEndSpacingUs < required
    ? `Camera needs at least ${(required / 1000).toFixed(3)} ms between exposure ends.`
    : null;
}

export function defaultZigzagBatchRows(profile: ScanProfile, maxHz?: number | null, timed = false): number | null {
  for (let rows = Math.ceil(profile.zigzag_rows / ZIGZAG_MAX_BATCHES); rows < profile.zigzag_rows; rows++) {
    if (!zigzagCadenceWarning(profile, maxHz, timed, rows)) return rows;
  }
  return null;
}

export function nearestBatchRows(profile: ScanProfile, wanted: number, maxHz?: number | null, timed = false) {
  const total = profile.zigzag_rows;
  const n = Math.max(1, Math.min(total, Math.round(wanted)));
  for (let d = 0; d < total; ++d) {
    for (const rows of [n + d, n - d]) {
      if (rows >= 1 && rows <= total && !zigzagCadenceWarning(profile, maxHz, timed, rows))
        return rows;
    }
  }
  return total;
}

function minimumFourierPeriodUs(cameraHz: number): number {
  const { min, max } = FOURIER_PERIOD_US_RANGE;
  return Math.min(max, Math.max(min, minimumCameraPeriodUs(cameraHz)));
}

export function scanFrequencyRange(profile: ScanProfile, maxHz?: number | null) {
  const { min, max } = authoringRange(profile);
  const cameraHz = knownScanRate(maxHz) ?? FALLBACK_SCAN_MAX_HZ;
  const orbitsPerFrame = !profile.scan_fourier && profile.scan_mode === "ellipse" ? 2 : 1;
  const motionHz = cameraHz * orbitsPerFrame;
  const minPeriodUs = Math.ceil(minimumCameraPeriodUs(cameraHz) / orbitsPerFrame);
  // A rounded period can be half a microsecond longer than its ideal value.
  const upper = Math.min(max, motionHz, 1e6 / (minPeriodUs - .5));
  const ticks = Math.floor((upper + upper * Number.EPSILON) * HZ_SCALE);
  const hz = ticks / HZ_SCALE;
  const safeHz = hz <= motionHz && hz <= max && sweepUs(hz) >= minPeriodUs ? hz : (ticks - 1) / HZ_SCALE;
  const executableHz = profile.scan_fourier
    ? normalizeScanHz(1e6 / minimumFourierPeriodUs(cameraHz), FOURIER_HZ_RANGE)
    : safeHz;
  return { min, max: Math.max(min, Math.min(safeHz, executableHz)) };
}

export function scanFrequency(profile: ScanProfile, range = authoringRange(profile)): number {
  const hz = profile.scan_fourier ? 1e6 / profile.scan_fourier.periodUs : profile.scan_hz;
  return normalizeScanHz(hz, range);
}

/** The controller executes whole microseconds, including authored Fourier periods. */
export function scanFrequencyPatch(profile: ScanProfile, value: number, maxHz?: number | null): ScopePatch {
  const range = scanFrequencyRange(profile, maxHz);
  const hz = normalizeScanHz(value, range);
  const shape = profile.scan_fourier;
  if (!shape) return { scan_hz: hz };

  const minPeriodUs = minimumFourierPeriodUs(knownScanRate(maxHz) ?? FALLBACK_SCAN_MAX_HZ);
  let periodUs = hz === range.max ? minPeriodUs : sweepUs(hz);
  // At higher rates a keyboard step can round back to the same whole period.
  if (periodUs === shape.periodUs) periodUs += Math.sign(scanFrequency(profile, range) - hz);
  periodUs = Math.min(FOURIER_PERIOD_US_RANGE.max, Math.max(minPeriodUs, periodUs));
  return { scan_fourier: { ...shape, periodUs } };
}

/** Clamp the active frequency while preserving an authored period already within bounds. */
export function clampScanProfileHz(profile: ScanProfile, maxHz?: number | null): ScanProfile {
  const shape = profile.scan_fourier;
  if (shape) {
    const periodUs = minimumFourierPeriodUs(knownScanRate(maxHz) ?? FALLBACK_SCAN_MAX_HZ);
    return shape.periodUs < periodUs ? { ...profile, scan_fourier: { ...shape, periodUs } } : profile;
  }
  // A Snake must retain the emitter's row and frame times. The planner checks
  // camera capability before arming the scan.
  if (profile.scan_mode === 'zigzag') return profile;
  const hz = normalizeScanHz(profile.scan_hz, scanFrequencyRange(profile, maxHz));
  return hz === profile.scan_hz ? profile : { ...profile, scan_hz: hz };
}

/** Rotate the geometric path by a half turn around the aimed center. */
export function reverseScanPatch(profile: ScanProfile): ScopePatch {
  const shape = profile.scan_fourier;
  if (!shape) return { scan_axis_deg: normalizeAxisDeg(profile.scan_axis_deg + 180) };
  return {
    scan_fourier: {
      ...shape,
      dc: invertOffset(shape.dc, true),
      harmonics: shape.harmonics.map(({ k, cos, sin }) => ({
        k, cos: invertOffset(cos, true), sin: invertOffset(sin, true),
      })),
    },
  };
}

