import { describe, expect, it } from 'vitest';
import { makeMat } from '@lib/mat';
import { createPhaseKernel, rowMisalignment } from '../modules/mirror-link/optical-detector';
import { OpticalLock, phaseSamplingPlan } from '../modules/mirror-link/optical-lock';
import { appliedScan, eyeScanPlan, nominalTiming } from '../modules/mirror-link/scan-program';
import { mirrorLink } from '../modules/mirror-link/contract';

// Mulberry32: the same noise on every run.
const noise = (seed: number) => () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
};

const snake = (rows: number, batchRows: number, readoutUs: number) => {
    const plan = eyeScanPlan({
        ...mirrorLink.state.scan_profiles.L, scan_mode: 'zigzag', zigzag_rows: rows, zigzag_batch_rows: batchRows,
        zigzag_row_duration_us: 7000, zigzag_row_blank_us: 500, zigzag_flyback_blank_us: 20_000,
    });
    return appliedScan(plan, nominalTiming(plan), readoutUs);
};

// Readout longer than the row blank: even batches in one frame, odd in the next.
it.each([[256, 4, 5000], [256, 4, 0], [96, 24, 5000], [120, 24, 5000]])('samples %i rows in batches of %i, readout %i us', async (rows, batchRows, readoutUs) => {
    const scan = snake(rows, batchRows, readoutUs);
    const batches = Math.ceil(rows / batchRows);
    expect(scan.windows).toHaveLength(batches);
    expect(scan.periodUs).toBe((readoutUs ? 2 : 1) * (rows * 7500 + 20_000));
    const params = phaseSamplingPlan(scan)!;
    const kernel = createPhaseKernel(params);
    const mat = makeMat(new Uint8Array(80 * 60), [60, 80], 1);
    // The camera stamps the end of an exposure.
    const closes = Array.from({ length: 4 }, (_, n) => scan.windows.map((w, slot) => ({ us: 1e6 + n * scan.periodUs + w.tOffsetUs + w.pulseUs, slot }))).flat();
    const sampled: number[] = [];
    for (const [i, { us, slot }] of closes.entries()) {
        const out = await kernel.process({ L: { seq: i + 1, deviceTimestamp: us * 1000 + (i % 3) * 100_000, mat } });
        if (out && 'misaligned' in out.values) sampled.push(slot);
    }
    // Rolling pictures are read at four places a pass, single exposures once all are in.
    const perPass = params.stacked ? params.samples : params.samples.slice(-1);
    expect(sampled.slice(-perPass.length)).toEqual(perPass);
    expect(sampled.length).toBeGreaterThanOrEqual(2 * perPass.length);
});

/** Rows of 7584 µs, four blinks each: antiphase is 474 µs off. */
const STRIDE_US = 7584, ANTIPHASE_US = 474;
/** How far the nearest phase that lines the rows up is, one every half blink. */
const offBy = (us: number) => Math.min(Math.abs(us) % (2 * ANTIPHASE_US), 2 * ANTIPHASE_US - Math.abs(us) % (2 * ANTIPHASE_US));
/** What a picture `us` off reads, over the blur of its edges. */
const reads = (us: number) => Math.max(.05, offBy(us) / ANTIPHASE_US);

it.each([-470, -205, -103, 0, 108, 220, 470])('lines up a phase %i us off within three steps, and keeps it', seed => {
    const pll = new OpticalLock(STRIDE_US);
    for (let look = 0; look < 300; look++) {
        const error = pll.offsetNs / 1000 - seed + look * 3;
        pll.observe(reads(error));
        if (look >= 5) expect(pll.state).toBe('Tracking');
        if (pll.state === 'Tracking') expect(offBy(error)).toBeLessThan(.3 * ANTIPHASE_US);
    }
});

it('goes the other way when a step makes it worse, and that way first from then on', () => {
    const pll = new OpticalLock(STRIDE_US);
    expect(pll.observe(reads(200))).toBeCloseTo(200_000, -4);
    expect(pll.observe(reads(400))).toBeCloseTo(-400_000, -4);
    expect(pll.observe(reads(0))).toBe(0);
    expect(pll.state).toBe('Searching');
    pll.observe(reads(0));
    expect(pll.state).toBe('Tracking');
    expect(pll.observe(reads(70))).toBeLessThan(0);
});

it('tracks only what was measured at the phase flown', () => {
    const pll = new OpticalLock(STRIDE_US);
    pll.observe(.05);
    expect(pll.state).toBe('Searching');
    pll.observe(.05);
    expect(pll.state).toBe('Tracking');
    // A step that may land out of bounds is not shown as tracking.
    expect(pll.observe(.2)).not.toBe(0);
    expect(pll.state).toBe('Searching');
});

it('is out of range where no phase lines the rows up, back where it held, until the picture does', () => {
    const pll = new OpticalLock(STRIDE_US);
    for (let look = 0; look < 12; look++) {
        pll.observe(1);
        expect(pll.state).not.toBe('Tracking');
    }
    expect(pll.state).toBe('Out of range');
    expect(pll.offsetNs).toBe(0);
    expect(pll.observe(1)).toBe(0);
    pll.observe(.05);
    pll.observe(.05);
    expect(pll.state).toBe('Tracking');
});

it('waits where it is without a picture, and searches again with one', () => {
    const pll = new OpticalLock(STRIDE_US);
    expect(pll.observe(null)).toBe(0);
    expect(pll.state).toBe('No signal');
    pll.observe(.5);
    // Unread, a step stands: only a picture can tell that it went the wrong way.
    expect(pll.observe(null)).toBe(0);
    expect(pll.offsetNs).toBe(237_000);
    pll.observe(.5);
    expect(pll.state).toBe('Searching');
});

it('never strays further than a half blink from the phase it held', () => {
    for (let seed = 0; seed < 200; seed++) {
        const pll = new OpticalLock(STRIDE_US), random = noise(seed);
        for (let look = 0; look < 200; look++) {
            // Never good enough to track.
            pll.observe(.31 + .69 * random());
            expect(pll.state).not.toBe('Tracking');
            expect(Math.abs(pll.offsetNs)).toBeLessThanOrEqual(4 * ANTIPHASE_US * 1000);
        }
    }
});

describe('row misalignment', () => {
    /** Opposite rows' stripes `shift` of a half cycle either way, 5 px a row, as bright as `level` each. */
    const picture = (shift: number, level: number) => new Uint8Array(400 * 200).map((_, i) => {
        const x = i % 400, y = Math.floor(i / 400);
        if (x < 20 || x >= 380 || y < 20 || y >= 180) return 0;
        const on = (way: number) => ((x - 20) / 90 + way * shift / 4 + 10) % 1 < .5;
        // The spot is wider than a row: each lights its neighbours.
        return Math.min(255, level * (+on(1) + +on(-1)));
    });
    const read = (shift: number, level = 110) => rowMisalignment(picture(shift, level), 400, 200, 1, 32);

    it.each([0, .1, .25, .5, .75, .9, 1])('reads %f of the way to antiphase as that', shift => {
        for (const level of [70, 90, 120]) expect(read(shift, level)).toBeCloseTo(shift, 1);
    });
    it('reads the green channel', () => {
        const grey = picture(.5, 110), pixels = new Uint8Array(grey.length * 4);
        grey.forEach((v, i) => { pixels[4 * i + 1] = v; });
        expect(rowMisalignment(pixels, 400, 200, 4, 32)).toBe(read(.5));
    });
    it('reads nothing off a saturated picture, whose single strokes look like both', () => {
        for (const shift of [0, .5, 1]) expect(read(shift, 255)).toBe('saturated');
    });
    it('takes light across the whole view, without gaps, for the room\'s', () => {
        const room = (rows: number) => new Uint8Array(400 * 200).map((_, i) => i < rows * 400 ? 130 : 0);
        for (const rows of [15, 100, 200]) expect(rowMisalignment(room(rows), 400, 200, 1, 32)).toBe('dark');
        expect(rowMisalignment(new Uint8Array(400 * 200), 400, 200, 1, 32)).toBe('dark');
    });
});

it('anchors only to a measured flyback between consecutive frames', async () => {
    const kernel = createPhaseKernel({
        rows: 32, gapsUs: [20_000, 10_000, 10_000, 10_000], stacked: true, samples: [2],
    });
    const mat = makeMat(new Uint8Array(80 * 60), [60, 80], 1);
    const sample = (seq: number, ms: number) => kernel.process({ L: { seq, deviceTimestamp: ms * 1e6, mat } });

    // Neither a first timestamp equal to wrap nor a skipped exposure is a flyback.
    expect(await sample(1, 20)).toBeNull();
    expect(await sample(2, 30)).toBeNull();
    expect(await sample(3, 40)).toBeNull();
    expect(await sample(5, 60)).toBeNull();
    expect(await sample(6, 70)).toBeNull();
    expect(await sample(7, 80)).toBeNull();
    // The next valid flyback follows a 300 us phase move.
    expect(await sample(8, 100.3)).toBeNull();
    expect(await sample(9, 110.3)).toBeNull();
    expect(await sample(10, 120.3)).toMatchObject({ values: { misaligned: null, deviceTimestamp: 120_300_000 } });
});

it('scores a stack only once a whole pass has followed the pattern', async () => {
    const kernel = createPhaseKernel({ rows: 32, gapsUs: [20_000, 10_000, 10_000, 10_000], stacked: true, samples: [1] });
    const mat = makeMat(new Uint8Array(80 * 60), [60, 80], 1);
    const scoredAt: number[] = [];
    let last: object = {}, seq = 0;
    for (let k = 0; k < 24; k++) {
        seq++;
        // The exposure before a flyback is missed: its stack holds two batches at the next sample.
        if (k === 14) continue;
        const ms = 100 + 50 * Math.floor(k / 4) + 10 * (k % 4);
        const out = await kernel.process({ L: { seq, deviceTimestamp: ms * 1e6, mat } });
        if (out) last = out.values;
        if (out && 'misaligned' in out.values) scoredAt.push(k);
    }
    expect(scoredAt).toEqual([5, 9, 13, 21]);
    expect(last).toMatchObject({ dropped: 1, restarts: 1 });
});
