// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Mat } from 'core/Vision';
import type { KernelFactory } from '@orchestrator/vision-kernel';

const GAP_TOLERANCE_US = 1000;

/** A pixel this bright is lit, and one this bright says no more than that. */
const LIT = 65, FULL = 250;
/** The width lit and the width lit by both ways add up to twice the LED's duty: this, half on and half off. */
const EVEN = [.82, 1.12] as const;

/** Why a picture has no row alignment to read: no light, only the
 *  room's, too much at full scale, light at the edge of the view, too few pixels
 *  a row, or stripes that are not as wide as their gaps. */
export type PictureFault = 'dark' | 'room' | 'saturated' | 'clipped' | 'small' | 'uneven';

/** How far the rows drawn one way sit from those drawn the other: the share
 *  of the width that only one of them lights. Both draw the same stripes, so
 *  it is 0 where they line up and grows in step with the phase error to 1 in
 *  antiphase, at any brightness below full scale. The median of a few bands of rows, so
 *  a tilted picture does not blur it; the turns at both sides are left out. */
export function rowMisalignment(data: Uint8Array, width: number, height: number, channels: number, rows: number): number | PictureFault {
    const stride = width * channels, green = channels > 1 ? 1 : 0;
    const xs = new Uint32Array(width), ys = new Uint32Array(height);
    let count = 0, full = 0;
    for (let y = 0; y < height; y += 2) {
        for (let x = 0, i = y * stride + green; x < width; x += 2, i += channels * 2) {
            if (data[i]! < LIT) continue;
            xs[x]!++; ys[y]!++; count++;
            if (data[i]! >= FULL) full++;
        }
    }
    if (count < 400) return 'dark';
    const edge = (hist: Uint32Array, sign: number) => {
        let i = sign > 0 ? 0 : hist.length - 1, remaining = count * .002;
        while (remaining > 0) { remaining -= hist[i]!; i += sign; }
        return i - sign;
    };
    const left = edge(xs, 1), right = edge(xs, -1), top = edge(ys, 1), bottom = edge(ys, -1);
    const w = right - left, h = bottom - top;
    const mx = width * .01, my = height * .01;
    const cut = left < mx || top < my || right >= width - mx || bottom >= height - my;
    // The room lights the whole width evenly; a blinking LED leaves gaps in it.
    const across = Array.from({ length: 24 }, (_, k) =>
        xs.subarray(left + Math.floor(w * k / 24), left + Math.floor(w * (k + 1) / 24)).reduce((a, b) => a + b, 0));
    const gap = across.slice(3, -3).some(n => n < count / 48);
    if (cut && !gap && w > width * .9) return 'room';
    if (full > count * .6) return 'saturated';
    if (cut) return 'clipped';
    if (w < 100 || Math.round(h / rows) < 2) return 'small';
    const from = left + Math.round(w * .14), to = right - Math.round(w * .14), pad = h * .05;
    const bands = Math.min(8, Math.floor(rows / 4)), each = (h - 2 * pad) / bands;
    // Columns count less toward both ends, so a stripe cut off there does not tilt the shares.
    const weights = Float32Array.from({ length: to - from }, (_, i) => (1 - Math.cos(2 * Math.PI * (i + .5) / (to - from))) / (to - from));
    const read = Array.from({ length: bands }, (_, k) => {
        const y0 = Math.round(top + pad + k * each), y1 = Math.round(top + pad + (k + 1) * each);
        const profile = new Float32Array(to - from);
        for (let y = y0; y < y1; y++)
            for (let x = from, i = y * stride + from * channels + green; x < to; x++, i += channels) profile[x - from]! += data[i]!;
        const sorted = profile.slice().sort();
        const mean = profile.reduce((sum, v, i) => sum + v * weights[i]!, 0);
        // Lit by both ways. In antiphase nothing is, and twice the mean stands in for it.
        const full = Math.max(sorted[Math.floor(sorted.length * .9)]!, 2 * mean);
        const share = (level: number) => profile.reduce((sum, v, i) => v > level * full ? sum + weights[i]! : sum, 0);
        return { lit: share(.25), both: share(.8) };
    });
    const median = (key: 'lit' | 'both') => read.map(r => r[key]).sort((a, b) => a - b)[bands >> 1]!;
    const lit = median('lit'), both = median('both');
    // A bright stroke taken for both adds up to more.
    if (lit + both < EVEN[0] || lit + both > EVEN[1]) return 'uneven';
    return lit - both;
}

const alike = (a: number, b: number) => Math.abs(a - b) < GAP_TOLERANCE_US;

/** Whether the gaps tell every place in the pattern apart: no rotation repeats it. */
export const placeable = (gapsUs: readonly number[]) =>
    gapsUs.slice(1).every((_, r) => !gapsUs.every((g, k) => alike(g, gapsUs[(k + r + 1) % gapsUs.length]!)));

function isLit(data: Uint8Array, channels: number): boolean {
    let count = 0;
    for (let i = channels > 1 ? 1 : 0; i < data.length; i += channels * 17)
        if (data[i]! >= LIT && ++count >= 4) return true;
    return false;
}

/** What the detector has seen since it started, with every result. */
export type PhaseFrames = {
    frames: number;
    /** Frames with the emitter's light in them. */
    lit: number;
    /** Median time between the frames of the last pass. */
    spacingMs: number | null;
    /** Share of the last pass's gaps that follow the exposure pattern. */
    matched: number | null;
    /** Frames the detector missed, by their sequence numbers. */
    dropped: number;
    /** Times the pattern broke off, and the stack with it. */
    restarts: number;
};
/** `misaligned` only where a sample was taken; null with the `fault` that hid it. */
export type PhaseResult = PhaseFrames & { deviceTimestamp: number; misaligned?: number | null; fault?: PictureFault | null };

const REPORT_NS = 1e9;

/** Finds a frame's place in the exposure pattern on the camera clock, which
 * stamps the end of an exposure: the gap from the end of the exposure before
 * to that of exposure `k` is `gapsUs[k]`. Every gap rules out the places it
 * does not fit; the place is known once one is left. A stacked picture is
 * scored at each of `samples` once a whole pass has followed the pattern,
 * single exposures all together at the last. */
export const createPhaseKernel: KernelFactory = params => {
    const rows = Number(params.rows);
    const gaps = params.gapsUs as number[], samples = params.samples as number[];
    const all = gaps.map((_, k) => k);
    const after = (places: number[], dt: number) =>
        places.map(k => (k + 1) % gaps.length).filter(k => alike(dt, gaps[k]!));
    let prev = 0, previousSeq = -1, places = all;
    let scores: (number | PictureFault)[] = [];
    let frames = 0, lit = 0, dropped = 0, restarts = 0, reportedAt = 0;
    /** Frames in a row that follow the pattern. */
    let run = 0;
    let pass: { us: number; fits: boolean }[] = [];
    const seen = (): PhaseFrames => ({
        frames, lit, dropped, restarts,
        spacingMs: pass.length ? pass.map(g => g.us).sort((a, b) => a - b)[pass.length >> 1]! / 1000 : null,
        matched: pass.length ? pass.filter(g => g.fits).length / pass.length : null,
    });
    /** The score due at this frame's place, if any. */
    const sample = (mat: Mat<Uint8Array>): number | PictureFault | null => {
        const at = places.length === 1 ? samples.indexOf(places[0]!) : -1;
        if (at < 0) return null;
        if (params.stacked && run < gaps.length) return null;
        const score = rowMisalignment(mat, mat.shape[1]!, mat.shape[0]!, mat.channels, rows);
        if (params.stacked) return score;
        if (at === 0) scores = [];
        scores.push(score);
        if (at !== samples.length - 1 || scores.length !== samples.length) return null;
        return scores.find(s => typeof s === 'string') ?? (scores as number[]).reduce((a, b) => a + b, 0) / scores.length;
    };
    return {
        process(read) {
            const f = read.L ?? read.R;
            if (!f?.deviceTimestamp) return null;
            frames++;
            if (isLit(f.mat, f.mat.channels)) lit++;
            // Only the gap between consecutive camera samples counts: two
            // around a skipped one can add up to a flyback.
            const consecutive = prev > 0 && f.seq === previousSeq + 1;
            const dt = (f.deviceTimestamp - prev) / 1000;
            const next = consecutive ? after(places, dt) : [];
            if (prev > 0) pass = [...pass, { us: dt, fits: next.length > 0 }].slice(-gaps.length);
            if (prev > 0) dropped += Math.max(0, f.seq - previousSeq - 1);
            if (!next.length && run > 1) restarts++;
            run = next.length ? run + 1 : 1;
            previousSeq = f.seq;
            prev = f.deviceTimestamp;
            if (!next.length) scores = [];
            places = next.length ? next : consecutive ? after(all, dt) : [];
            if (!places.length) places = all;
            const score = sample(f.mat);
            if (score === null && prev - reportedAt < REPORT_NS) return null;
            reportedAt = prev;
            const values: PhaseResult = { ...seen(), deviceTimestamp: prev };
            if (score !== null) Object.assign(values, typeof score === 'number' ? { misaligned: score, fault: null } : { misaligned: null, fault: score });
            return { values, frames: [] };
        },
        setParams() {}, dispose() {},
    };
};
