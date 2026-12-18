// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
import type { ScanProfile } from './contract';
import { activeWindows, delayWindowMarkers, normalizeExposureDelayUs, patternOffset, patternPath, patternPeriodUs, sweepUs, windowMarkers, timedWindowMarkers, triangleSweepUs, type WindowMarker, type PathOffsets } from './scan';
import { rasterMarkers, rasterPhaseRad, rasterTiming } from "./raster-timing";
import { zigzagDefinition } from "./zigzag";
import { ellipseFourier, fourierOffset, MIN_PERIODIC_SAMPLES, SAMPLES_PER_FOURIER_HARMONIC, validateFourierScan } from './periodic';

/** Named presets and explicit Fourier paths share one full-period definition. */
export function scanDefinition(p: ScanProfile, resetDurationUs = 1, transferRampUs?: number) {
    const custom = p.scan_fourier;
    if (custom) validateFourierScan(custom);
    const zigzag = !custom && p.scan_mode === "zigzag" ? zigzagDefinition(p, transferRampUs) : null;
    // The named ring repeats the orbit geometry during the blank half of the frame.
    const orbitUs = !custom && p.scan_mode === 'ellipse' ? sweepUs(p.scan_hz) : null;
    const periodUs = orbitUs !== null ? 2 * orbitUs : custom?.periodUs ?? zigzag?.periodUs ?? patternPeriodUs(p.scan_mode, p.scan_hz);
    const ellipse = orbitUs !== null
        ? ellipseFourier(orbitUs, p.scan_axis_deg, p.scan_amp, p.scan_ratio) : null;
    const offsetAt = custom ? (phase: number) => fourierOffset(custom, phase)
        : zigzag ? zigzag.offsetAt
        : ellipse ? (phase: number) => fourierOffset(ellipse, 2 * phase)
        : (phase: number) => patternOffset(p.scan_mode, phase, p.scan_axis_deg, p.scan_amp, p.scan_ratio, p.scan_mode === "sawtooth" && resetDurationUs === 0 ? undefined : p.scan_hz, p.tri_rise_share);
    const mode = custom ? 'ellipse' as const : p.scan_mode;
    const hz = custom || zigzag ? 1e6 / periodUs : p.scan_hz;
    const triangleDurations = !custom && p.scan_mode === "triangle" ? triangleSweepUs(p.scan_hz, p.tri_rise_share) : null;
    return { periodUs, offsetAt, mode, hz, triangleDurations, zigzag, orbitUs,
        minSamples: Math.max((orbitUs === null ? 1 : 2) * MIN_PERIODIC_SAMPLES, SAMPLES_PER_FOURIER_HARMONIC * Math.max(0, ...(custom?.harmonics.map(h => h.k) ?? []))),
        authoring: custom ? 'fourier-v1' as const : zigzag ? 'zigzag-piecewise' as const : p.scan_mode === 'ellipse' ? 'ellipse-h1' as const
            : p.scan_mode === 'triangle' ? 'triangle-piecewise' as const : 'sawtooth-exact' as const,
    };
}

export function profileWindowMarkers(p: ScanProfile, resetDurationUs = 1): WindowMarker[] {
    if (!p.scan_fourier && p.scan_mode === 'zigzag') return rasterMarkers(p);
    const d = scanDefinition(p, resetDurationUs);
    if (d.orbitUs !== null) return [{ tOffsetUs: 0, pulseUs: d.orbitUs }];
    const markers = windowMarkers(!p.scan_fourier && p.scan_mode === "sawtooth" && resetDurationUs === 0 ? "ellipse" : d.mode, d.hz, p.scan_fourier ? [p.scan_window] : activeWindows(p.scan_mode, p), p.tri_rise_share);
    if (!d.triangleDurations) return markers;
    return markers.flatMap((m, i) => d.triangleDurations![i]! > 0 && (i === 0 ? p.tri_trigger_rise !== false : p.tri_trigger_fall !== false)
        ? [{ ...m, sweep: i === 0 ? 'rise' as const : 'fall' as const }] : []);
}
export function timedProfileWindowMarkers(p: ScanProfile, raw: readonly WindowMarker[], pulseUs: number, resetDurationUs = 1) {
    if (!p.scan_fourier && (p.scan_mode === 'zigzag' || p.scan_mode === 'ellipse')) {
        const pulse = Math.max(1, Math.round(pulseUs));
        return {
            markers: raw.map(m => ({ ...m, pulseUs: Math.min(pulse, m.pulseUs) })),
            overrun: raw.some(m => pulse > m.pulseUs),
        };
    }
    const d = scanDefinition(p, resetDurationUs);
    return timedWindowMarkers(d.mode === "sawtooth" && resetDurationUs === 0 ? "ellipse" : d.mode,
        d.hz, raw, pulseUs, p.tri_rise_share);
}

export function profilePhaseRad(p: ScanProfile): number {
    if (p.scan_fourier) return p.scan_phase;
    if (p.scan_mode === "zigzag") return rasterPhaseRad(p);
    return p.scan_mode === "ellipse" ? p.scan_phase / 2 : p.scan_phase;
}

/** Apply the active profile’s marker-only delay without changing its waveform. */
export function delayedProfileMarkers(p: ScanProfile, markers: readonly WindowMarker[], triggerWidth = true): WindowMarker[] {
    if (!p.scan_fourier && p.scan_mode === 'zigzag') {
        // Extend each edge equally into the dark turn without consuming
        // the camera release gap or changing exposure-end spacing.
        const delay = p.snake_control_delay_us ?? 0;
        const pad = triggerWidth && markers.length > 1
            ? Math.max(0, Math.min(delay, Math.floor((p.zigzag_row_blank_us - 300) / 2))) : 0;
        const padded = pad ? markers.map(m => ({ ...m, pulseUs: m.pulseUs + 2 * pad })) : markers;
        return delayWindowMarkers(padded, rasterTiming(p).periodUs, delay - pad);
    }
    const d = scanDefinition(p);
    if (d.orbitUs !== null) return markers.map(m => ({ ...m }));
    if (!p.scan_fourier && p.scan_mode === 'sawtooth')
        return delayWindowMarkers(markers, d.periodUs, p.saw_control_delay_us ?? 0);
    const P = d.periodUs;
    const offsets = p.tri_exposure_delay_us ?? [0, 0];
    return markers.map((m, i) => {
        const offset = !p.scan_fourier && p.scan_mode === 'triangle'
            ? normalizeExposureDelayUs(offsets[p.tri_window_sync ? 0 : m.sweep === "fall" ? 1 : m.sweep === "rise" ? 0 : i] ?? 0) : 0;
        return delayWindowMarkers([m], P, offset + p.scan_exposure_delay_us)[0]!;
    });
}
export function profilePath(p: ScanProfile, n: number): PathOffsets {
    const d = scanDefinition(p);
    if (d.zigzag) return { offsets: [0, ...d.zigzag.knotsUs].map(t => d.offsetAt(t / d.periodUs)), closed: true };
    if (d.orbitUs !== null && p.scan_ratio > 0) {
        const count = 2 * Math.max(3, Math.ceil(n / 2));
        return { offsets: Array.from({ length: count }, (_, k) => d.offsetAt(k / count)), closed: true };
    }
    if (!p.scan_fourier) return patternPath(p.scan_mode, p.scan_axis_deg, p.scan_amp, p.scan_ratio, n);
    n = Math.max(n, d.minSamples);
    return { offsets: Array.from({ length: n }, (_, k) => d.offsetAt(k / n)), closed: true };
}
export function profileWindowPaths(p: ScanProfile, markers: readonly WindowMarker[], n: number, resetDurationUs = 1) {
    const d = scanDefinition(p, resetDurationUs);
    if (p.scan_fourier || d.orbitUs !== null) n = Math.max(n, d.minSamples);
    return markers.map(m => {
        const count = Math.max(2, Math.ceil(m.pulseUs / d.periodUs * n) + 1);
        const times = Array.from({ length: count }, (_, i) => m.tOffsetUs + m.pulseUs * i / (count - 1));
        for (const knot of d.zigzag ? [0, ...d.zigzag.knotsUs] : []) {
            const t = knot < m.tOffsetUs ? knot + d.periodUs : knot;
            if (t > m.tOffsetUs && t < m.tOffsetUs + m.pulseUs) times.push(t);
        }
        return times.sort((a, b) => a - b).map(t => d.offsetAt(t / d.periodUs));
    });
}
