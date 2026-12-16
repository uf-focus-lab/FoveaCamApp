// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { ScanProfile } from './contract';
import { FOURIER_PERIOD_US_RANGE } from './periodic';
import { invertOffset, normalizeAxisDeg, normalizeScanHz, normalizeScanPhase, SCAN_HZ_DIGITS, SCAN_HZ_RANGE, sweepUs } from './scan';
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

function minimumCameraPeriodUs(cameraHz: number): number {
  const periodUs = Math.floor(1e6 / cameraHz);
  return 1e6 / periodUs <= cameraHz ? periodUs : periodUs + 1;
}

function minimumFourierPeriodUs(cameraHz: number): number {
  const { min, max } = FOURIER_PERIOD_US_RANGE;
  return Math.min(max, Math.max(min, minimumCameraPeriodUs(cameraHz)));
}

export function scanFrequencyRange(profile: ScanProfile, maxHz?: number | null) {
  const { min, max } = authoringRange(profile);
  const cameraHz = knownScanRate(maxHz) ?? FALLBACK_SCAN_MAX_HZ;
  const minPeriodUs = minimumCameraPeriodUs(cameraHz);
  // A rounded period can be half a microsecond longer than its ideal value.
  const upper = Math.min(max, cameraHz, 1e6 / (minPeriodUs - .5));
  const ticks = Math.floor((upper + upper * Number.EPSILON) * HZ_SCALE);
  const hz = ticks / HZ_SCALE;
  const safeHz = hz <= cameraHz && hz <= max && sweepUs(hz) >= minPeriodUs ? hz : (ticks - 1) / HZ_SCALE;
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

/** Clockwise from twelve o'clock. Pointer angles wrap on the same circle as the schedule. */
export function phaseDialAngle(x: number, y: number): number {
  return normalizeScanPhase(Math.atan2(x, -y));
}
