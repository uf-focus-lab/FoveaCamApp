// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { ScanProfile, ScanWindow } from './contract';
import { clampWindow, normalizeAxisDeg, WINDOW_MAX, WINDOW_MIN, SCAN_PROFILE_KEYS, type WindowMarker } from './scan';
import { arrowSlider } from '@src/ui/slider-step';
import type { ScanScope } from './scan-program';

export type ScopeEdge = 'start' | 'end' | 'body';
export type ScopePatch = Partial<ScanProfile>;
/** Session profile proxies expose values through get(), without enumerable own keys. */
export function snapshotScopeProfile(profile: ScanProfile): ScanProfile {
  const snapshot = Object.fromEntries(SCAN_PROFILE_KEYS.map(key => [key, profile[key]])) as ScanProfile;
  return { ...snapshot, saw_window: [...profile.saw_window] };
}

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
export function compassStep(axis: number, direction: -1 | 1, continuous = false): number {
  return normalizeAxisDeg(continuous ? axis + direction * .1 : arrowSlider(axis, 1, direction));
}

/** The scope's exposure windows; a Timed camera holds the first window's length. */
export function scopeMarkers(scope: ScanScope | null, timed = false): WindowMarker[] {
  const windows = scope?.markers ?? [];
  const pulseUs = windows[0]?.pulseUs ?? 0;
  return timed ? windows.map(w => ({ ...w, pulseUs })) : windows;
}

/** One drag applied to the pointer-down snapshot. Only the sawtooth's window
 *  is drawn by hand: it is a fraction of the sweep, `sweepUs` long. */
export function scopeDragPatch(profile: ScanProfile, index: number, edge: ScopeEdge, deltaUs: number, sweepUs: number): ScopePatch {
  if (!Number.isFinite(deltaUs) || profile.scan_mode !== 'sawtooth' || index !== 0) return {};
  const sweep = sweepUs;
  if (!(sweep > 0)) return {};
  const [start, end] = clampWindow(profile.saw_window);
  const delta = deltaUs / sweep;
  const shift = clamp(delta, -start, WINDOW_MAX - end);
  const window: ScanWindow = edge === 'body' ? [start + shift, end + shift]
    : edge === 'start' ? [clamp(start + delta, 0, end - WINDOW_MIN), end]
    : [start, clamp(end + delta, start + WINDOW_MIN, WINDOW_MAX)];
  return { saw_window: clampWindow(window) };
}
/** `markers` with the hand-drawn window where `patch` puts it, before the scan is planned on it. */
export function movedMarkers(markers: readonly WindowMarker[], profile: ScanProfile, patch: ScopePatch, sweepUs: number): WindowMarker[] {
  const to = patch.saw_window;
  if (!to) return [...markers];
  const from = clampWindow(profile.saw_window);
  const start = (to[0] - from[0]) * sweepUs;
  const end = (to[1] - from[1]) * sweepUs;
  return markers.map((m, i) => i === 0 ? { ...m, tOffsetUs: m.tOffsetUs + start, pulseUs: m.pulseUs + end - start } : m);
}
type ScopeMarker = { tOffsetUs: number; pulseUs: number };
/** Repeat at the marker's own period, within an independently chosen time axis. */
export function repeatScopeWindows(markers: readonly ScopeMarker[], period: number, visible: readonly [number, number] = [-.5 * period, 1.5 * period]) {
  const [low, high] = visible;
  if (!(period > 0) || !Number.isFinite(period) || !Number.isFinite(low) || !Number.isFinite(high) || high < low) return [];
  return markers.flatMap((m, index) => {
    if (!Number.isFinite(m.tOffsetUs) || !Number.isFinite(m.pulseUs) || m.pulseUs < 0) return [];
    const first = Math.ceil((low - m.tOffsetUs - m.pulseUs) / period);
    const last = Math.floor((high - m.tOffsetUs) / period);
    return Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => {
      const cycle = first + i, start = m.tOffsetUs + cycle * period;
      return { index, start, end: start + m.pulseUs, cycle };
    });
  });
}
