// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { rasterTiming } from './raster-timing';
import { refusedTitle } from '@lib/motion-status';
import type { ScanProfile, ScanRefusal } from './contract';
import { normalizeScanHz, SCAN_HZ_DIGITS, SCAN_HZ_RANGE, sweepUs, ZIGZAG_MAX_BATCHES } from './scan';
import type { ScopePatch } from './scope-interaction';

export const SCAN_PATTERNS = [
  { value: 'ellipse', label: 'Ring', title: 'Orbits around the target' },
  { value: 'zigzag', label: 'Snake', title: 'Rows across the target; no decoder reads it' },
  { value: 'sawtooth', label: 'Sawtooth', title: 'Sweeps along one line, then a fast return' },
] as const;

/** Tooltip of a planner refusal, or only of one that names this key. */
export const refusedFor = (refused?: ScanRefusal | null, key?: string): string | null =>
  refused && (!key || refused.keys.includes(key)) ? refusedTitle(refused.fault, refused.detail) : null;
/** What a refused control carries, else its own tooltip. */
export function refusedAttrs(refused: ScanRefusal | null | undefined, key: string, title?: string) {
  const refusal = refusedFor(refused, key);
  return refusal ? { class: 'ui-refused', title: title ? `${refusal}\n${title}` : refusal, 'aria-invalid': true } : { title };
}

const FALLBACK_SCAN_MAX_HZ = 100;
const HZ_SCALE = 10 ** SCAN_HZ_DIGITS;
/** Shortest sawtooth sweep the kernel draws. */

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

export function scanFrequencyRange(profile: ScanProfile, maxHz?: number | null) {
  const { min, max } = SCAN_HZ_RANGE;
  const cameraHz = knownScanRate(maxHz) ?? FALLBACK_SCAN_MAX_HZ;
  const orbitsPerFrame = profile.scan_mode === "ellipse" ? 2 : 1;
  const motionHz = cameraHz * orbitsPerFrame;
  const cameraPeriodUs = Math.ceil(minimumCameraPeriodUs(cameraHz) / orbitsPerFrame);
  const minPeriodUs = cameraPeriodUs;
  // A rounded period can be half a microsecond longer than its ideal value.
  const upper = Math.min(max, motionHz, 1e6 / (minPeriodUs - .5));
  const ticks = Math.floor((upper + upper * Number.EPSILON) * HZ_SCALE);
  const hz = ticks / HZ_SCALE;
  const safeHz = hz <= motionHz && hz <= max && sweepUs(hz) >= minPeriodUs ? hz : (ticks - 1) / HZ_SCALE;
  return { min, max: Math.max(min, safeHz) };
}

export function scanFrequency(profile: ScanProfile, range: { min: number; max: number } = SCAN_HZ_RANGE): number {
  return normalizeScanHz(profile.scan_hz, range);
}

export function scanFrequencyPatch(profile: ScanProfile, value: number, maxHz?: number | null): ScopePatch {
  return { scan_hz: normalizeScanHz(value, scanFrequencyRange(profile, maxHz)) };
}

export function clampScanProfileHz(profile: ScanProfile, maxHz?: number | null): ScanProfile {
  // A Snake must retain the emitter's row and frame times. The planner checks
  // camera capability before arming the scan.
  if (profile.scan_mode === 'zigzag') return profile;
  const hz = normalizeScanHz(profile.scan_hz, scanFrequencyRange(profile, maxHz));
  return hz === profile.scan_hz ? profile : { ...profile, scan_hz: hz };
}
