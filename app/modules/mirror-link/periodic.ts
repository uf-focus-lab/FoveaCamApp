// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
// Host-only periodic authoring and calibrated voltage compilation. No MCU dependency.
import type { Point2d } from 'core/Geometry';
import type { Pos } from '@lib/controller-codec';

/** One phase produces a 2D angular offset, before aiming, vergence and A2V.
 * periodUs is the FULL period; schedule phase belongs to the run's epoch. */
export type FourierScan = {
    version: 1;
    frame: 'wide-angular-offset';
    units: 'rad';
    periodUs: number;
    dc: Point2d;
    harmonics: Array<{ k: number; cos: Point2d; sin: Point2d }>;
};
export const MAX_FOURIER_HARMONIC = 64;
export const MIN_PERIODIC_SAMPLES = 128;
export const SAMPLES_PER_FOURIER_HARMONIC = 8;
export const FOURIER_PERIOD_US_RANGE = {
    min: SAMPLES_PER_FOURIER_HARMONIC * MAX_FOURIER_HARMONIC,
    max: 2_000_000,
} as const;
const finitePoint = (p: unknown): p is Point2d => !!p && typeof p === 'object'
    && Number.isFinite((p as Point2d).x) && Number.isFinite((p as Point2d).y);

/** Strict for public authoring. Invalid shapes are never silently truncated. */
export function validateFourierScan(value: unknown): asserts value is FourierScan {
    const s = value as FourierScan | null;
    if (!s || s.version !== 1 || s.frame !== 'wide-angular-offset' || s.units !== 'rad')
        throw new Error('Fourier scan requires version 1, wide-angular-offset frame and rad units');
    if (!Number.isSafeInteger(s.periodUs) || s.periodUs < FOURIER_PERIOD_US_RANGE.min || s.periodUs > FOURIER_PERIOD_US_RANGE.max)
        throw new Error(`Fourier full period must be an integer from ${FOURIER_PERIOD_US_RANGE.min} to ${FOURIER_PERIOD_US_RANGE.max} microseconds`);
    if (!finitePoint(s.dc) || !Array.isArray(s.harmonics) || s.harmonics.length > MAX_FOURIER_HARMONIC)
        throw new Error('Invalid Fourier DC or harmonic list');
    const seen = new Set<number>();
    for (const h of s.harmonics) {
        if (!h || !Number.isInteger(h.k) || h.k < 1 || h.k > MAX_FOURIER_HARMONIC || seen.has(h.k)
            || !finitePoint(h.cos) || !finitePoint(h.sin))
            throw new Error('Fourier harmonics need unique integer k in 1..64 and finite vector coefficients');
        seen.add(h.k);
    }
}

/** Preferences are forgiving at load, but never mutate/copy coefficients by reference. */
export function readFourierScan(value: unknown): FourierScan | null {
    try { validateFourierScan(value); return structuredClone(value); }
    catch { return null; }
}

export function fourierOffset(shape: FourierScan, phase01: number): Point2d {
    if (!Number.isFinite(phase01)) throw new Error('Periodic phase must be finite');
    const phase = (phase01 - Math.floor(phase01)) * 2 * Math.PI;
    let { x, y } = shape.dc;
    for (const h of shape.harmonics) {
        const c = Math.cos(h.k * phase), s = Math.sin(h.k * phase);
        x += h.cos.x * c + h.sin.x * s;
        y += h.cos.y * c + h.sin.y * s;
    }
    return { x, y };
}

/** An ellipse is exactly H1 in angular space, including a sinusoidal line. */
export function ellipseFourier(periodUs: number, axisDeg: number, ampDeg: number, ratio: number): FourierScan {
    const t = axisDeg * Math.PI / 180, a = ampDeg * Math.PI / 180;
    return {
        version: 1, frame: 'wide-angular-offset', units: 'rad', periodUs, dc: { x: 0, y: 0 },
        harmonics: [{ k: 1,
            cos: { x: a * Math.cos(t), y: a * Math.sin(t) },
            sin: { x: -ratio * a * Math.sin(t), y: ratio * a * Math.cos(t) } }],
    };
}

export type VoltagePair = { left: Pos; right: Pos };
export type CompiledVoltageSample = VoltagePair & { tOffsetUs: number };
export type PeriodicCompilation = {
    samples: CompiledVoltageSample[];
    metadata: {
        authoring: 'fourier-v1' | 'ellipse-h1' | 'triangle-piecewise' | 'sawtooth-exact' | 'zigzag-piecewise';
        sampleCount: number;
        periodUs: number;
        grid: 'uniform-rounded-us' | 'piecewise-us';
        /** Maximum per-axis voltage fitting error at independent probes.
         * This estimate excludes DAC quantization and mirror dynamics. */
        estimatedMaxErrorVolts: number;
        toleranceVolts: number;
        exposedToleranceVolts?: number;
        saturated: boolean;
        maxRequestedVolts: number;
        voltageLimit: number | null;
        resetDurationUs?: number;
    };
};
export type PeriodicCompileOptions = {
    periodUs: number;
    offsetAt(phase01: number): Point2d;
    /** Existing anglesAt -> inverseTriangulate -> per-eye A2V chain. */
    voltsAt(offset: Point2d): VoltagePair;
    authoring: PeriodicCompilation['metadata']['authoring'];
    /** Exact piecewise knots (e.g. saw P-1). Forces timestamped playback. */
    knotsUs?: number[];
    terminalOffset?: Point2d;
    minSamples?: number;
    maxSamples?: number;
    toleranceVolts?: number;
    voltageLimit?: number;
    /** Compatibility only: named presets historically saturated at this limit. */
    rangePolicy?: 'reject' | 'clamp';
    eye?: 'L' | 'R';
};

/** Compile the entire calibrated path, refining until the sampled interpolation
 * error target is met. Fail visibly on invalid/range-limited paths or exhaustion.
 * No unmeasured dynamic inverse is applied here. */
export function compilePeriodic(o: PeriodicCompileOptions): PeriodicCompilation {
    const P = o.periodUs, max = o.maxSamples ?? 1024, min = o.minSamples ?? MIN_PERIODIC_SAMPLES, tolerance = o.toleranceVolts ?? 0.003;
    if (!Number.isSafeInteger(P) || P < 2 || P > 0xffffffff || !Number.isInteger(max) || max < 2 || max > 2048)
        throw new Error('Invalid periodic sample budget or period');
    if (!Number.isInteger(min) || min < 2 || min > max) throw new Error('Invalid periodic minimum sample count');
    if (!(tolerance > 0) || !Number.isFinite(tolerance) || (o.voltageLimit !== undefined && (o.voltageLimit < 0 || !Number.isFinite(o.voltageLimit))))
        throw new Error('Invalid periodic voltage tolerance or limit');
    const keys = o.eye === 'L' ? ['left'] as const : o.eye === 'R' ? ['right'] as const : ['left', 'right'] as const;
    let saturated = false, maxRequestedVolts = 0;
    const at = (t: number): VoltagePair => {
        const offset = t === P && o.terminalOffset ? o.terminalOffset : o.offsetAt(t / P);
        if (!finitePoint(offset)) throw new Error('Periodic path produced a non-finite angular offset');
        const v = o.voltsAt(offset);
        if (!finitePoint(v.left) || !finitePoint(v.right)) throw new Error('Periodic calibration produced a non-finite voltage');
        for (const key of keys) {
            const peak = Math.max(Math.abs(v[key].x), Math.abs(v[key].y));
            maxRequestedVolts = Math.max(maxRequestedVolts, peak);
            if (o.voltageLimit !== undefined && peak > o.voltageLimit) {
                if (o.rangePolicy !== 'clamp') throw new Error(`Periodic ${key} voltage exceeds controller limit (${o.voltageLimit} V)`);
                saturated = true;
                v[key] = { x: Math.max(-o.voltageLimit, Math.min(o.voltageLimit, v[key].x)), y: Math.max(-o.voltageLimit, Math.min(o.voltageLimit, v[key].y)) };
            }
        }
        return v;
    };
    const knots = [...(o.knotsUs ?? []), ...(o.terminalOffset ? [P] : [])];
    if (knots.some(t => !Number.isSafeInteger(t) || t < 0 || t > P || (t === P && !o.terminalOffset))) throw new Error('Invalid periodic knot');
    const segmentError = (a: CompiledVoltageSample, b: CompiledVoltageSample) => {
        const duration = b.tOffsetUs - a.tOffsetUs;
        if (duration <= 1) return 0;
        let error = 0;
        for (const f of [0.25, 0.5, 0.75]) {
            const t = Math.round(a.tOffsetUs + f * duration);
            if (t === a.tOffsetUs || t === b.tOffsetUs) continue;
            const fraction = (t - a.tOffsetUs) / duration, truth = at(t);
            for (const key of keys) for (const axis of ['x', 'y'] as const)
                error = Math.max(error, Math.abs(truth[key][axis] - (a[key][axis] + fraction * (b[key][axis] - a[key][axis]))));
        }
        return error;
    };
    const result = (samples: CompiledVoltageSample[], error: number): PeriodicCompilation => ({ samples, metadata: {
        authoring: o.authoring, sampleCount: samples.length, periodUs: P,
        grid: knots.length ? 'piecewise-us' : 'uniform-rounded-us',
        estimatedMaxErrorVolts: error, toleranceVolts: tolerance,
        saturated, maxRequestedVolts, voltageLimit: o.voltageLimit ?? null,
    } });

    let n = Math.min(max, P, min);
    for (;;) {
        const times = [...new Set(Array.from({ length: n }, (_, k) => Math.round(k * P / n)).concat(knots))].sort((a, b) => a - b);
        if (times.length > max) {
            n -= times.length - max;
            continue;
        }
        const samples = times.map(tOffsetUs => ({ tOffsetUs, ...at(tOffsetUs) }));
        let error = 0;
        const wrap = { ...samples[0]!, tOffsetUs: P };
        for (let i = 0; i < samples.length - (o.terminalOffset ? 1 : 0); i++) {
            error = Math.max(error, segmentError(samples[i]!, samples[i + 1] ?? wrap));
        }
        if (error <= tolerance) return result(samples, error);
        if (samples.length >= max || n >= P) throw new Error(`Periodic interpolation error ${error.toPrecision(3)} V exceeds ${tolerance} V at ${samples.length} samples`);
        const next = Math.min(max - knots.filter(t => !times.includes(t)).length, P, n * 2);
        // Leave room for mandatory nonuniform knots on the final refinement.
        const previous = n;
        n = Math.min(next, max - knots.length);
        if (n <= previous) throw new Error('Periodic sample budget exhausted before meeting voltage accuracy');
    }
}
