// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
import { channels, dac2volt, type Pos } from '@lib/controller-codec';
import type { CompiledVoltageSample, PeriodicCompilation } from './periodic';
import type { zigzagDefinition } from './zigzag';

const AXES = ['x', 'y'] as const;
const EXPOSED_TOLERANCE_VOLTS = 0.003;
const BLANK_TOLERANCE_VOLTS = dac2volt(4);
const PROBES = [1 / 8, 1 / 4, 3 / 8, 1 / 2, 5 / 8, 3 / 4, 7 / 8];

type Controls = [Pos, Pos, Pos, Pos];
export type CubicVoltageSegment = {
    start_us: number;
    end_us: number;
    controls: Controls;
};

function magnitude(p: Pos) {
    return Math.max(Math.abs(p.x), Math.abs(p.y));
}

function fittedControls(start: Pos, third: Pos, twoThirds: Pos, end: Pos): Controls {
    const innerA = { x: 0, y: 0 }, innerB = { x: 0, y: 0 };
    // Invert the Bernstein weights at 1/3 and 2/3 relative to the first control.
    for (const axis of AXES) {
        const span = end[axis] - start[axis];
        const a = 27 * (third[axis] - start[axis]) - span;
        const b = 27 * (twoThirds[axis] - start[axis]) - 8 * span;
        innerA[axis] = start[axis] + (2 * a - b) / 18;
        innerB[axis] = start[axis] + (2 * b - a) / 18;
    }
    return [start, innerA, innerB, end];
}

export function cubicVoltageAt([a, b, c, d]: Controls, u: number): Pos {
    const v = 1 - u, w0 = v ** 3, w1 = 3 * u * v * v, w2 = 3 * u * u * v, w3 = u ** 3;
    return { x: w0 * a.x + w1 * b.x + w2 * c.x + w3 * d.x,
        y: w0 * a.y + w1 * b.y + w2 * c.y + w3 * d.y };
}

function quantizedVoltage(p: Pos, biasVolts: number, voltageLimit: number): Pos {
    const [xp, xn, yp, yn] = channels(p, biasVolts, voltageLimit);
    return { x: dac2volt(xp - xn), y: dac2volt(yp - yn) };
}

export function cubicPeakSlew([a, b, c, d]: Controls, durationUs: number): number {
    let peak = 0;
    for (const axis of AXES) {
        const l = b[axis] - a[axis], m = c[axis] - b[axis], r = d[axis] - c[axis];
        // The slope is quadratic, so its only possible interior extremum is its vertex.
        const u = (l - m) / (l - 2 * m + r);
        peak = Math.max(peak, Math.abs(l), Math.abs(r));
        if (u > 0 && u < 1) peak = Math.max(peak, Math.abs((1 - u) ** 2 * l + 2 * u * (1 - u) * m + u ** 2 * r));
    }
    return peak * 3000 / durationUs;
}

export function snakeVoltageSegments(samples: CompiledVoltageSample[], biasVolts: number, voltageLimit: number): CubicVoltageSegment[] {
    const segments: CubicVoltageSegment[] = [];
    for (let i = 0; i < samples.length; i += 2) {
        const a = samples[i]!, b = samples[i + 1]!;
        segments.push({ start_us: a.tOffsetUs, end_us: b.tOffsetUs, controls: [
            quantizedVoltage(a.left, biasVolts, voltageLimit), quantizedVoltage(a.right, biasVolts, voltageLimit),
            quantizedVoltage(b.left, biasVolts, voltageLimit), quantizedVoltage(b.right, biasVolts, voltageLimit),
        ] });
    }
    return segments;
}

export function compileSnakeCubic(
    geometry: ReturnType<typeof zigzagDefinition>,
    voltsAt: (offset: Pos) => Pos,
    { maxSamples, voltageLimit, biasVolts, maxSlewVoltsPerMs }: {
        maxSamples: number; voltageLimit?: number; biasVolts: number; maxSlewVoltsPerMs?: number;
    },
): PeriodicCompilation & {
    metadata: { voltageLimit: number };
    peakSlewVoltsPerMs: number;
} {
    const P = geometry.periodUs;
    if (!Number.isSafeInteger(P) || P < 2 || P > 0xffffffff) throw new Error('Invalid Snake period');
    if (geometry.motionError) throw new Error(geometry.motionError);
    if (!Number.isFinite(biasVolts) || biasVolts < 0 || biasVolts > 200 ||
        (voltageLimit !== undefined && (!Number.isFinite(voltageLimit) || voltageLimit < 0)))
        throw new Error('Invalid Snake voltage limit or bias');
    if (maxSlewVoltsPerMs !== undefined && (!(maxSlewVoltsPerMs > 0) || !Number.isFinite(maxSlewVoltsPerMs)))
        throw new Error('Invalid Snake voltage slew limit');
    const limit = Math.min(voltageLimit ?? Infinity, 2 * biasVolts, 2 * (200 - biasVolts));
    let maxRequestedVolts = 0, estimatedMaxErrorVolts = 0, peakSlewVoltsPerMs = 0;
    const at = (t: number) => {
        const p = voltsAt(geometry.offsetAt(t / P));
        const peak = magnitude(p);
        if (!Number.isFinite(peak)) throw new Error('Snake calibration produced a non-finite voltage');
        if (peak > limit) throw new Error(`Snake voltage exceeds controller limit (${limit} V)`);
        maxRequestedVolts = Math.max(maxRequestedVolts, peak);
        return p;
    };
    const times = [0, ...geometry.cubicKnotsUs, P];
    const samples: CompiledVoltageSample[] = [];
    const budgetError = () => new Error('Snake cubic sample budget exhausted before meeting voltage accuracy. Reduce the row count or amplitude.');
    if (2 * (times.length - 1) > maxSamples) throw budgetError();

    function fit(startUs: number, endUs: number, start: Pos, end: Pos, tolerance: number) {
        const duration = endUs - startUs;
        const controls = fittedControls(start, at(startUs + duration / 3), at(startUs + 2 * duration / 3), end);
        let error = 0;
        for (const u of PROBES) {
            const v = at(startUs + u * duration), fitted = cubicVoltageAt(controls, u);
            error = Math.max(error, Math.abs(v.x - fitted.x), Math.abs(v.y - fitted.y));
        }
        // A Bézier curve is contained by its control hull. Subdivision can
        // remove outlying controls even when the intended path stays in range.
        const inRange = controls.every(p => magnitude(p) <= limit);
        const quantized = inRange ? controls.map(p => quantizedVoltage(p, biasVolts, limit)) as Controls : controls;
        const validHull = inRange && quantized.every(p => magnitude(p) <= limit);
        if (!validHull || error > tolerance) {
            if (duration <= 1) {
                if (!validHull) throw new Error(`Snake voltage exceeds controller limit (${limit} V)`);
                throw new Error('Snake cubic voltage accuracy requires smaller than one microsecond segments');
            }
            const split = startUs + Math.floor(duration / 2), mid = at(split);
            fit(startUs, split, start, mid, tolerance);
            fit(split, endUs, mid, end, tolerance);
            return;
        }
        const slew = Math.max(cubicPeakSlew(controls, duration), cubicPeakSlew(quantized, duration));
        if (maxSlewVoltsPerMs !== undefined && slew > maxSlewVoltsPerMs)
            throw new Error(`Snake exceeds the ${maxSlewVoltsPerMs} V/ms voltage slew limit. Increase blank or sweep time, or reduce the amplitude.`);
        if (samples.length + 2 > maxSamples) throw budgetError();
        estimatedMaxErrorVolts = Math.max(estimatedMaxErrorVolts, error);
        peakSlewVoltsPerMs = Math.max(peakSlewVoltsPerMs, slew);
        const [p0, p1, p2, p3] = controls;
        samples.push({ tOffsetUs: startUs, left: p0, right: p1 }, { tOffsetUs: endUs, left: p2, right: p3 });
    }

    const first = at(0);
    let start = first;
    for (let i = 0; i + 1 < times.length; i++) {
        const a = times[i]!, b = times[i + 1]!, end = b === P ? first : at(b);
        fit(a, b, start, end, geometry.isBlankAt(a) ? BLANK_TOLERANCE_VOLTS : EXPOSED_TOLERANCE_VOLTS);
        start = end;
    }
    return { samples, peakSlewVoltsPerMs, metadata: {
        authoring: 'zigzag-piecewise', grid: 'piecewise-us', sampleCount: samples.length, periodUs: P,
        estimatedMaxErrorVolts, toleranceVolts: BLANK_TOLERANCE_VOLTS, exposedToleranceVolts: EXPOSED_TOLERANCE_VOLTS,
        saturated: false, maxRequestedVolts, voltageLimit: limit,
    } };
}
