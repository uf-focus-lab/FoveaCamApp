// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
import type { ScanProfile } from './contract';
import { rasterTiming } from './raster-timing';

// A cubic solves the double-integrator transfer with minimum integrated
// squared acceleration for fixed positions, velocities and duration.
export function transfer(start: number, end: number, startSpeed: number, endSpeed: number, duration: number, f: number) {
    const h = f * f * (3 - 2 * f);
    return start + h * (end - start) +
        duration * f * (1 - f) * ((1 - f) * startSpeed - f * endSpeed);
}

/** The four ends of the first and last exposed rows, in perimeter order. */
export function zigzagZone(p: ScanProfile) {
    if (p.scan_fourier || p.scan_mode !== "zigzag") return null;
    const x = p.zigzag_amp_x * Math.PI / 180;
    const y = p.zigzag_rows === 1 ? 0 : p.zigzag_amp_y * Math.PI / 180;
    return [{ x: -x, y: -y }, { x, y: -y }, { x, y }, { x: -x, y }];
}

export function zigzagDefinition(p: ScanProfile, transferRampUs = 3000) {
    const { rows, strideUs: stride, periodUs } = rasterTiming(p);
    const duration = p.zigzag_row_duration_us;
    const blank = p.zigzag_row_blank_us;
    const flyback = p.zigzag_flyback_blank_us;
    const ax = p.zigzag_amp_x * Math.PI / 180, ay = p.zigzag_amp_y * Math.PI / 180;
    const rowY = (slot: number) => rows === 1 ? 0 : ay * (2 * slot / (rows - 1) - 1);
    const rowX = (row: number) => row % 2 ? ax : -ax;
    const gapAfter = (row: number) => blank + (row === rows - 1 ? flyback : 0);
    // Limit endpoint excursions in long blanks. Brake to rest and accelerate
    // back over the characterized ramp, leaving the rest for a quiet transfer.
    const rampForBlank = (gap: number) => gap > 2 * transferRampUs
        ? Math.min(transferRampUs, Math.max(1, Math.round(duration / 8))) : 0;

    const shapeTimes = new Set<number>();
    const previewTimes: number[] = [];
    let motionError: string | null = null;
    for (let row = 0; row < rows; row++) {
        const next = (row + 1) % rows;
        if (gapAfter(row) === 0) {
            if (-rowX(row) !== rowX(next) || rowY(row) !== rowY(next))
                motionError = row === rows - 1
                    ? 'Snake needs a nonzero final blank to return to the first row'
                    : 'Snake needs a nonzero row blank to move to the next row';
            // Preserve the start/end of a velocity ramp when no turn time is available.
            const ramp = Math.max(1, Math.round(duration / 8));
            if (row + 1 < rows) shapeTimes.add((row + 1) * stride + ramp);
            else shapeTimes.add(ramp);
            shapeTimes.add(row * stride + duration - ramp);
        }
        const gap = gapAfter(row), ramp = rampForBlank(gap);
        if (ramp) {
            shapeTimes.add(row * stride + duration + ramp);
            shapeTimes.add(row * stride + duration + gap - ramp);
        } else if (gap > 1) {
            previewTimes.push(row * stride + duration + Math.round(gap / 2));
        }
        shapeTimes.add(row * stride);
        shapeTimes.add(row * stride + duration);
    }
    shapeTimes.delete(0);
    shapeTimes.delete(periodUs);
    const cubicKnotsUs = [...shapeTimes].sort((a, b) => a - b);
    const knotsUs = [...cubicKnotsUs, ...previewTimes].sort((a, b) => a - b);

    function rowMotion(row: number) {
        const ramp = Math.max(1, Math.round(duration / 8));
        const rampIn = gapAfter((row + rows - 1) % rows) === 0 ? ramp : 0;
        const rampOut = gapAfter(row) === 0 ? ramp : 0;
        const speed = -2 * rowX(row) / (duration - (rampIn + rampOut) / 2);
        return { rampIn, rampOut, speed };
    }

    return { periodUs, knotsUs, cubicKnotsUs, motionError,
        isBlankAt(tUs: number) {
            const row = Math.min(rows - 1, Math.floor(tUs / stride));
            return tUs - row * stride >= duration;
        },
        offsetAt(phase: number) {
            const t = (phase - Math.floor(phase)) * periodUs;
            const row = Math.min(rows - 1, Math.floor(t / stride));
            const elapsed = t - row * stride;
            const { rampIn, rampOut, speed } = rowMotion(row);
            if (elapsed <= duration) {
                let x = rowX(row) + speed * (elapsed - rampIn / 2);
                if (elapsed < rampIn) x = rowX(row) + speed * elapsed ** 2 / (2 * rampIn);
                if (elapsed > duration - rampOut) x = -rowX(row) - speed * (duration - elapsed) ** 2 / (2 * rampOut);
                return { x, y: rowY(row) };
            }
            const next = (row + 1) % rows;
            const gap = gapAfter(row);
            const f = (elapsed - duration) / gap;
            const start = -rowX(row), end = rowX(next), entrySpeed = rowMotion(next).speed;
            const blankElapsed = elapsed - duration;
            const ramp = rampForBlank(gap);
            let x = transfer(start, end, speed, entrySpeed, gap, f);
            if (ramp) {
                const brakeEnd = start + speed * ramp / 2;
                const approachStart = end - entrySpeed * ramp / 2;
                if (blankElapsed <= ramp) {
                    x = transfer(start, brakeEnd, speed, 0, ramp, blankElapsed / ramp);
                } else if (blankElapsed >= gap - ramp) {
                    x = transfer(approachStart, end, 0, entrySpeed, ramp, (blankElapsed - gap + ramp) / ramp);
                } else {
                    x = transfer(brakeEnd, approachStart, 0, 0, gap - 2 * ramp, (blankElapsed - ramp) / (gap - 2 * ramp));
                }
            }
            return {
                x,
                y: transfer(rowY(row), rowY(next), 0, 0, gap, f),
            };
        },
    };
}
