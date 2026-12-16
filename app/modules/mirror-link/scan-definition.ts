// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
import type { ScanProfile } from './contract';
import { activeWindows, delayWindowMarkers, normalizeExposureDelayUs, patternOffset, patternPath, patternPeriodUs, windowMarkers, triangleSweepUs, type WindowMarker, type PathOffsets } from './scan';
import { ellipseFourier, fourierOffset, MIN_PERIODIC_SAMPLES, SAMPLES_PER_FOURIER_HARMONIC, validateFourierScan } from './periodic';

/** Named presets and explicit Fourier paths share one full-period definition. */
export function scanDefinition(p: ScanProfile, resetDurationUs = 1) {
    const custom = p.scan_fourier;
    if (custom) validateFourierScan(custom);
    const periodUs = custom?.periodUs ?? patternPeriodUs(p.scan_mode, p.scan_hz);
    const ellipse = !custom && p.scan_mode === 'ellipse'
        ? ellipseFourier(periodUs, p.scan_axis_deg, p.scan_amp, p.scan_ratio) : null;
    const offsetAt = custom ? (phase: number) => fourierOffset(custom, phase)
        : ellipse ? (phase: number) => fourierOffset(ellipse, phase)
        : (phase: number) => patternOffset(p.scan_mode, phase, p.scan_axis_deg, p.scan_amp, p.scan_ratio, p.scan_mode === "sawtooth" && resetDurationUs === 0 ? undefined : p.scan_hz, p.tri_rise_share);
    const mode = custom ? 'ellipse' as const : p.scan_mode;
    const hz = custom ? 1e6 / periodUs : p.scan_hz;
    const triangleDurations = !custom && p.scan_mode === "triangle" ? triangleSweepUs(p.scan_hz, p.tri_rise_share) : null;
    return { periodUs, offsetAt, mode, hz, triangleDurations,
        minSamples: Math.max(MIN_PERIODIC_SAMPLES, SAMPLES_PER_FOURIER_HARMONIC * Math.max(0, ...(custom?.harmonics.map(h => h.k) ?? []))),
        authoring: custom ? 'fourier-v1' as const : p.scan_mode === 'ellipse' ? 'ellipse-h1' as const
            : p.scan_mode === 'triangle' ? 'triangle-piecewise' as const : 'sawtooth-exact' as const,
    };
}

export function profileWindowMarkers(p: ScanProfile, resetDurationUs = 1): WindowMarker[] {
    const d = scanDefinition(p, resetDurationUs);
    const markers = windowMarkers(!p.scan_fourier && p.scan_mode === "sawtooth" && resetDurationUs === 0 ? "ellipse" : d.mode, d.hz, p.scan_fourier ? [p.scan_window] : activeWindows(p.scan_mode, p), p.tri_rise_share);
    if (!d.triangleDurations) return markers;
    return markers.flatMap((m, i) => d.triangleDurations![i]! > 0 && (i === 0 ? p.tri_trigger_rise !== false : p.tri_trigger_fall !== false)
        ? [{ ...m, sweep: i === 0 ? 'rise' as const : 'fall' as const }] : []);
}
/** Preserve marker identity; independent triangle placement precedes global delay. */
export function delayedProfileMarkers(p: ScanProfile, markers: readonly WindowMarker[]): WindowMarker[] {
    const P = scanDefinition(p).periodUs;
    const offsets = p.tri_exposure_delay_us ?? [0, 0];
    return markers.map((m, i) => {
        const offset = !p.scan_fourier && p.scan_mode === 'triangle'
            ? normalizeExposureDelayUs(offsets[p.tri_window_sync ? 0 : m.sweep === "fall" ? 1 : m.sweep === "rise" ? 0 : i] ?? 0) : 0;
        return delayWindowMarkers([m], P, offset + p.scan_exposure_delay_us)[0]!;
    });
}
export function profilePath(p: ScanProfile, n: number): PathOffsets {
    if (!p.scan_fourier) return patternPath(p.scan_mode, p.scan_axis_deg, p.scan_amp, p.scan_ratio, n);
    const d = scanDefinition(p);
    n = Math.max(n, d.minSamples);
    return { offsets: Array.from({ length: n }, (_, k) => d.offsetAt(k / n)), closed: true };
}
export function profileWindowPaths(p: ScanProfile, markers: readonly WindowMarker[], n: number, resetDurationUs = 1) {
    const d = scanDefinition(p, resetDurationUs);
    if (p.scan_fourier) n = Math.max(n, d.minSamples);
    return markers.map(m => {
        const count = Math.max(2, Math.ceil(m.pulseUs / d.periodUs * n) + 1);
        return Array.from({ length: count }, (_, i) => d.offsetAt((m.tOffsetUs + m.pulseUs * i / (count - 1)) / d.periodUs));
    });
}
