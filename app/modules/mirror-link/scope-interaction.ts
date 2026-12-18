// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { ScanMode, ScanProfile, ScanWindow } from './contract';
import { clampWindow, normalizeAxisDeg, slopeUs, triangleSweepUs, WINDOW_MAX, WINDOW_MIN, SCAN_EXPOSURE_DELAY_US_RANGE, SCAN_PROFILE_KEYS, type WindowMarker } from './scan';
import { arrowSlider } from '@src/ui/slider-step';
import { delayedProfileMarkers, profileWindowMarkers, timedProfileWindowMarkers, scanDefinition } from './scan-definition';

export type ScopeEdge = 'start' | 'end' | 'body';
export type ScopePatch = Partial<ScanProfile>;
/** Session profile proxies expose values through get(), without enumerable own keys. */
export function snapshotScopeProfile(profile: ScanProfile): ScanProfile {
  const snapshot = Object.fromEntries(SCAN_PROFILE_KEYS.map(key => [key, profile[key]])) as ScanProfile;
  return { ...snapshot, scan_window:[...profile.scan_window], saw_window:[...profile.saw_window], tri_window_rise:[...profile.tri_window_rise], tri_window_fall:[...profile.tri_window_fall], tri_exposure_delay_us:[...(profile.tri_exposure_delay_us ?? [0,0])] };
}

const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
export function compassStep(axis: number, direction: -1 | 1, continuous = false): number {
  return normalizeAxisDeg(continuous ? axis + direction * .1 : arrowSlider(axis, 1, direction));
}
export function compassDisplayAngle(axis: number, mode: ScanMode, inverted: boolean): number {
  return axis + (mode === 'sawtooth' ? 90 : 0) + (inverted ? 180 : 0);
}
function rawScopeMarkers(profile: ScanProfile, timed = false, resetDurationUs = 1): WindowMarker[] {
  const raw = profileWindowMarkers(profile, resetDurationUs);
  return timed ? timedProfileWindowMarkers(profile, raw, raw[0]?.pulseUs ?? 1, resetDurationUs).markers : raw;
}
export function scopeMarkers(profile: ScanProfile, timed = false, resetDurationUs = 1) {
  const raw = rawScopeMarkers(profile, timed, resetDurationUs);
  return profile.scan_fourier || profile.scan_mode === 'triangle' ? delayedProfileMarkers(profile, raw) : raw;
}
export function scopeMarkerName(marker: WindowMarker): 'Forward' | 'Return' {
  return marker.sweep === 'fall' ? 'Return' : 'Forward';
}
/** Apply one drag to the pointer-down snapshot; no accumulated rounding or torn window writes. */
export function scopeDragPatch(profile: ScanProfile, index: number, edge: ScopeEdge, deltaUs: number, timed = false, resetDurationUs = 1): ScopePatch {
  const {mode, hz, periodUs} = scanDefinition(profile, resetDurationUs);
  if (!Number.isFinite(deltaUs) || mode === 'zigzag' || (mode === 'ellipse' && !profile.scan_fourier)) return {};
  if (mode === 'sawtooth') {
    if (index !== 0) return {};
    const slope = resetDurationUs === 0 ? periodUs : slopeUs(mode, hz);
    const [start, end] = clampWindow(profile.saw_window);
    const delta = deltaUs / slope;
    const shift = clamp(delta, -start, WINDOW_MAX - end);
    const window: ScanWindow = edge === 'body' ? [start + shift, end + shift]
      : edge === 'start' ? [clamp(start + delta, 0, end - WINDOW_MIN), end]
      : [start, clamp(end + delta, start + WINDOW_MIN, WINDOW_MAX)];
    return { saw_window: clampWindow(window) };
  }
  const triangle = mode === 'triangle';
  const markers = rawScopeMarkers(profile, timed, resetDurationUs);
  const raw = markers[index];
  if (!raw) return {};
  const leg = raw.sweep === 'fall' ? 1 : 0;
  const legs = triangleSweepUs(hz, profile.tri_rise_share);
  const slope = triangle ? legs[leg] : slopeUs(mode, hz);
  if (!(slope > 0)) return {};
  const selected = triangle && !profile.tri_window_sync ? leg : 0;
  const key = mode === 'ellipse' ? 'scan_window' : selected === 0 ? 'tri_window_rise' : 'tri_window_fall';
  const offsets: [number, number] = [...(profile.tri_exposure_delay_us ?? [0, 0])];
  const start = raw.tOffsetUs + profile.scan_exposure_delay_us + (triangle ? offsets[selected] : 0);
  const end = start + raw.pulseUs;
  const translate = edge === 'body' || (timed && triangle && index > 0 && edge === 'start');
  if (translate) {
    if (!triangle) return { scan_exposure_delay_us: clamp(Math.round(profile.scan_exposure_delay_us + deltaUs), SCAN_EXPOSURE_DELAY_US_RANGE.min, SCAN_EXPOSURE_DELAY_US_RANGE.max) };
    offsets[selected] = clamp(Math.round(offsets[selected] + deltaUs), SCAN_EXPOSURE_DELAY_US_RANGE.min, SCAN_EXPOSURE_DELAY_US_RANGE.max);
    if (profile.tri_window_sync) offsets[1] = offsets[0];
    return { tri_exposure_delay_us: offsets };
  }
  if (timed && triangle && index > 0 && edge === 'end') return {};
  if (triangle && profile.tri_window_sync && legs[0] !== legs[1]) {
    const [a, b] = profile.tri_window_rise;
    const next: ScanWindow = edge === 'start'
      ? [clamp(a + deltaUs / slope, 0, b - WINDOW_MIN), b]
      : [a, clamp(b + deltaUs / slope, a + WINDOW_MIN, WINDOW_MAX)];
    return { tri_window_rise: next, tri_window_fall: [...next] };
  }
  let nextStart = start, nextEnd = end;
  if (edge === 'start') nextStart = clamp(start + deltaUs, end - WINDOW_MAX * slope, end - WINDOW_MIN * slope);
  else nextEnd = clamp(end + deltaUs, start + WINDOW_MIN * slope, start + WINDOW_MAX * slope);
  const primaryLeg = markers[0]?.sweep === 'fall' ? 1 : 0;
  const durationSlope = timed && triangle && profile.tri_window_sync ? legs[primaryLeg] : slope;
  const patch: ScopePatch = { [key]: [0, clamp((nextEnd - nextStart) / durationSlope, WINDOW_MIN, WINDOW_MAX)] };
  const delay = Math.round(nextStart - (triangle ? (leg === 1 ? legs[0] : 0) + profile.scan_exposure_delay_us : 0));
  const bounded = clamp(delay, SCAN_EXPOSURE_DELAY_US_RANGE.min, SCAN_EXPOSURE_DELAY_US_RANGE.max);
  if (triangle) {
    offsets[selected] = bounded;
    if (profile.tri_window_sync) {
      offsets[1] = offsets[0];
      patch.tri_window_fall = [...patch.tri_window_rise!];
    }
    patch.tri_exposure_delay_us = offsets;
  } else patch.scan_exposure_delay_us = bounded;
  return patch;
}
type ScopeMarker = { tOffsetUs: number; pulseUs: number };
export function scopeTimingDiffers(requestedPeriod: number, requested: readonly ScopeMarker[], appliedPeriod: number, applied: readonly ScopeMarker[]): boolean {
  return requestedPeriod !== appliedPeriod || requested.length !== applied.length || requested.some((m,i) => !applied[i] || Math.abs(m.tOffsetUs-applied[i].tOffsetUs)>1 || Math.abs(m.pulseUs-applied[i].pulseUs)>1);
}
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
