// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { KernelFactory } from '@orchestrator/vision-kernel';

export const GAP_TOLERANCE_US = 1000;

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

/** Detect the extra flyback interval on the camera clock. Use the same
 * interior batches on each pass, with one batch left for command delivery. */
export const createPhaseKernel: KernelFactory = params => {
    const rows = Number(params.rows), batches = Number(params.batches);
    const interval = Number(params.intervalUs), wrap = Number(params.wrapUs);
    const stacked = Boolean(params.stacked), sampleIndex = Number(params.sampleIndex);
    let prev = 0, previousSeq = -1, index = -1;
    const scores: number[] = [];
    return {
        process(frames) {
            const f = frames.L ?? frames.R;
            if (!f?.deviceTimestamp) return null;
            // A skipped exposure can make two interior gaps look just like
            // flyback. Reacquire on a pair of consecutive camera samples.
            const consecutive = prev > 0 && f.seq === previousSeq + 1;
            const dt = (f.deviceTimestamp - prev) / 1000;
            previousSeq = f.seq;
            prev = f.deviceTimestamp;
            if (!consecutive || dt <= 0) {
                index = -1;
                return null;
            }
            if (Math.abs(dt - wrap) < GAP_TOLERANCE_US) {
                index = 0;
                scores.length = 0;
            } else if (index < 0 || Math.abs(dt - interval) >= GAP_TOLERANCE_US) {
                index = -1;
                return null;
            } else index++;
            if (!index || index > batches - 2 || (stacked && index !== sampleIndex)) return null;
            const { mat } = f;
            const score = rowMismatch(mat, mat.shape[1]!, mat.shape[0]!, mat.channels, rows);
            if (stacked) return { values: { cost: score, deviceTimestamp: prev }, frames: [] };
            if (score !== null) scores.push(score);
            if (index !== batches - 2) return null;
            const cost = scores.length === index ? scores.reduce((a,b) => a+b,0) / index : null;
            return { values: { cost, deviceTimestamp: prev }, frames: [] };
        },
        setParams() {}, dispose() {},
    };
};
