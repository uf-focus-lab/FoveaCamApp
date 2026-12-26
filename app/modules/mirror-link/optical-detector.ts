// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { KernelFactory } from '@orchestrator/vision-kernel';

const GAP_TOLERANCE_US = 1000;

/** Opposite strokes displace detail in opposite directions. Estimate that
 * component from a vertical second difference at one row pitch, normalized
 * by horizontal detail. Ignore the edges, turns and shutter boundaries. */
export function rowMismatch(data: Uint8Array, width: number, height: number, channels: number, rows: number) {
    const stride = width * channels, green = channels > 1 ? 1 : 0;
    const xs = new Uint32Array(width), ys = new Uint32Array(height);
    let count = 0;
    for (let y = 0; y < height; y += 2) {
        for (let x = 0, i = y * stride + green; x < width; x += 2, i += channels * 2) {
            if (data[i]! < 65) continue;
            xs[x]!++; ys[y]!++; count++;
        }
    }
    if (count < 400) return null;
    const edge = (hist: Uint32Array, sign: number) => {
        let i = sign > 0 ? 0 : hist.length - 1, remaining = count * .002;
        while (remaining > 0) { remaining -= hist[i]!; i += sign; }
        return i - sign;
    };
    const left = edge(xs, 1), right = edge(xs, -1), top = edge(ys, 1), bottom = edge(ys, -1);
    const w = right - left, h = bottom - top, pitch = Math.round(h / rows);
    if (left < 2 || top < 2 || right >= width - 2 || bottom >= height - 2 || w < 100 || pitch < 2) return null;
    const dx = Math.round(w * .094), margin = Math.round(w * .14), dy = pitch * stride;
    const pad = Math.max(pitch * 3, Math.round(h * .15));
    let comb = 0, detail = 0, samples = 0;
    for (let y = top + pad; y < bottom - pad; ++y) {
        for (let x = left + margin; x < right - margin - dx; x += 2) {
            const i = y * stride + x * channels + green, j = i + dx * channels;
            const edges = data[i - dy]! + data[i + dy]!, mid = 2 * data[i]!;
            comb += (edges - mid) ** 2;
            detail += (edges + mid - data[j - dy]! - 2 * data[j]! - data[j + dy]!) ** 2;
            samples++;
        }
    }
    if (!samples || detail < samples * 32 ** 2 || !comb) return null;
    return Math.log(comb / detail) / 2;
}

const alike = (a: number, b: number) => Math.abs(a - b) < GAP_TOLERANCE_US;

/** Whether the gaps tell every place in the pattern apart: no rotation repeats it. */
export const placeable = (gapsUs: readonly number[]) =>
    gapsUs.slice(1).every((_, r) => !gapsUs.every((g, k) => alike(g, gapsUs[(k + r + 1) % gapsUs.length]!)));

/** Finds a frame's place in the exposure pattern on the camera clock: the gap
 * before exposure `k` of the pattern is `gapsUs[k]`. Every gap rules out the
 * places it does not fit; the place is known once one is left. Scores the
 * exposures `samples` of each pass and reports their mean at the last. */
export const createPhaseKernel: KernelFactory = params => {
    const rows = Number(params.rows);
    const gaps = params.gapsUs as number[], samples = params.samples as number[];
    const all = gaps.map((_, k) => k);
    const after = (places: number[], dt: number) =>
        places.map(k => (k + 1) % gaps.length).filter(k => alike(dt, gaps[k]!));
    let prev = 0, previousSeq = -1, places = all;
    let scores: (number | null)[] = [];
    return {
        process(frames) {
            const f = frames.L ?? frames.R;
            if (!f?.deviceTimestamp) return null;
            // Only the gap between consecutive camera samples counts: two
            // around a skipped one can add up to a flyback.
            const consecutive = prev > 0 && f.seq === previousSeq + 1;
            const dt = (f.deviceTimestamp - prev) / 1000;
            previousSeq = f.seq;
            prev = f.deviceTimestamp;
            const next = consecutive ? after(places, dt) : [];
            if (!next.length) scores = [];
            places = next.length ? next : consecutive ? after(all, dt) : [];
            if (!places.length) places = all;
            const at = places.length === 1 ? samples.indexOf(places[0]!) : -1;
            if (at < 0) return null;
            if (at === 0) scores = [];
            const { mat } = f;
            scores.push(rowMismatch(mat, mat.shape[1]!, mat.shape[0]!, mat.channels, rows));
            if (at !== samples.length - 1 || scores.length !== samples.length) return null;
            const cost = scores.includes(null) ? null : scores.reduce<number>((a, b) => a + b!, 0) / scores.length;
            return { values: { cost, deviceTimestamp: prev }, frames: [] };
        },
        setParams() {}, dispose() {},
    };
};
