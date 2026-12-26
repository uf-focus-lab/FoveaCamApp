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

it('goes the other way when a step makes it worse, and learns from tracking which way the clocks drift', () => {
    const pll = new OpticalLock(STRIDE_US);
    expect(pll.observe(reads(200))).toBeCloseTo(200_000, -4);
    expect(pll.observe(reads(400))).toBeCloseTo(-400_000, -4);
    expect(pll.observe(reads(0))).toBe(0);
    expect(pll.state).toBe('Searching');
    pll.observe(reads(0));
    expect(pll.state).toBe('Tracking');
    // Half as far while it does not know.
    expect(pll.observe(reads(70))).toBeCloseTo(-35_000, -3);
    expect(pll.observe(reads(115))).toBeCloseTo(105_000, -3);
    expect(pll.observe(reads(20))).toBe(0);
    expect(pll.observe(reads(70))).toBeCloseTo(70_000, -3);
    // An edit moves the picture, not the clocks.
    pll.restart();
    expect(pll.state).toBe('Searching');
    pll.observe(reads(20));
    pll.observe(reads(20));
    expect(pll.state).toBe('Tracking');
    expect(pll.observe(reads(70))).toBeCloseTo(70_000, -3);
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
    expect(pll.state).toBe('Unreadable');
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
        for (const rows of [15, 100, 200]) expect(rowMisalignment(room(rows), 400, 200, 1, 32)).toBe('room');
        expect(rowMisalignment(new Uint8Array(400 * 200), 400, 200, 1, 32)).toBe('dark');
    });
});

/** A scan of a blinking LED as the lock sees it: opposite rows `errorUs` off
 *  phase, one stroke as bright as `stroke`, `blinks` a row, on for `duty`. */
describe('the lock on what the detector reads', () => {
    const WIDTH = 480, ROWS = 32, PITCH = 5;
    type Emitter = { stroke: number; duty: number; blinks: number };
    /** The LED at `us`, 0 to 1. */
    const blink = ({ duty, blinks }: Emitter, us: number) => {
        const c = ((us / STRIDE_US * blinks) % 1 + 1) % 1, edge = 40 / STRIDE_US * blinks;
        const inside = c < duty ? Math.min(c, duty - c) : -Math.min(c - duty, 1 - c);
        return Math.max(0, Math.min(1, .5 + inside / edge));
    };
    const picture = (rowAt: (row: number, us: number) => number) => {
        const data = new Uint8Array(WIDTH * (ROWS * PITCH + 40));
        for (let row = 0; row < ROWS; row++) {
            const line = new Uint8Array(WIDTH);
            // Slower at one side: a quarter brighter there.
            for (let x = 20; x < WIDTH - 20; x++) {
                const us = (x - 20) / (WIDTH - 40) * STRIDE_US;
                line[x] = Math.min(255, rowAt(row, us) * (1 + .25 * us / STRIDE_US));
            }
            for (let y = 0; y < PITCH; y++) data.set(line, (20 + row * PITCH + y) * WIDTH);
        }
        return rowMisalignment(data, WIDTH, ROWS * PITCH + 40, 1, ROWS);
    };
    // The spot is wider than a row: rows of both ways light every line.
    const read = (e: Emitter, errorUs: number) => {
        const both = new Map<number, number>();
        return picture((_, us) => {
            if (!both.has(us)) both.set(us, e.stroke * (blink(e, us + errorUs) + blink(e, us - errorUs)));
            return both.get(us)!;
        });
    };
    /** Follows it for `forS`: the looks, their time and how far off each left the scan. */
    const follow = (emitter: Emitter, seedUs: number, driftUsPerS: number, cache: Map<number, ReturnType<typeof read>>, forS = 120) => {
        const lock = new OpticalLock(STRIDE_US), half = STRIDE_US / emitter.blinks / 2;
        const looks: { s: number; state: string; offUs: number }[] = [];
        for (let s = 6; s < forS;) {
            const error = lock.offsetNs / 1000 - seedUs + driftUsPerS * s;
            const near = error - Math.round(error / half) * half, at = Math.round(near / 3) * 3;
            if (!cache.has(at)) cache.set(at, read(emitter, at));
            const seen = cache.get(at)!;
            const moved = lock.observe(typeof seen === 'number' ? seen : null);
            const left = error + moved / 1000;
            looks.push({ s, state: lock.state, offUs: Math.abs(left - Math.round(left / half) * half) });
            // A step takes a whole pass to see.
            s += moved ? 5 : 1;
        }
        return looks;
    };
    const seeds = [-430, -300, -200, -120, 0, 80, 160, 250, 350, 474];

    // On for less than that and its strokes near full scale, an LED off phase looks like one on for longer in phase.
    it('never shows Tracking over 160 us off, whatever the gain, duty, phase and drift', () => {
        for (const stroke of [70, 100, 130, 150, 170, 190, 210, 230, 255])
            for (const duty of [.35, .4, .45, .48, .5, .55, .6, .65]) {
                if (stroke > 170 && stroke < 230 && duty < .45) continue;
                const cache = new Map();
                for (const seed of seeds) for (const drift of [3, -3, 5, -5]) {
                    const worst = Math.max(0, ...follow({ stroke, duty, blinks: 4 }, seed, drift, cache).filter(l => l.state === 'Tracking').map(l => l.offUs));
                    expect(worst, JSON.stringify({ stroke, duty, seed, drift })).toBeLessThan(160);
                }
            }
    });

    it.each([70, 85, 100])('tracks within 31 s, and stays, with strokes at %i of 255', stroke => {
        const cache = new Map();
        for (const seed of seeds) for (const drift of [3, -3, 5, -5]) {
            const looks = follow({ stroke, duty: .5, blinks: 4 }, seed, drift, cache);
            const locked = looks.find(l => l.state === 'Tracking');
            expect(locked?.s, JSON.stringify({ seed, drift })).toBeLessThan(31);
            expect(looks.at(-1)!.state).toBe('Tracking');
        }
    });

    it.each([3, 5, 8])('lines up %i blinks a row too', blinks => {
        const cache = new Map();
        for (const seed of seeds) {
            const looks = follow({ stroke: 100, duty: .5, blinks }, seed, 3, cache);
            expect(looks.some(l => l.state === 'Tracking'), `${seed}`).toBe(true);
            for (const l of looks) if (l.state === 'Tracking') expect(l.offUs).toBeLessThan(230);
        }
    });

    it('never tracks an LED that sends data', () => {
        for (const manchester of [true, false]) for (let seed = 0; seed < 20; seed++) {
            const random = noise(seed), bits = Array.from({ length: (ROWS + 2) * 16 }, () => random() < .5 ? 1 : 0);
            const at = (row: number, us: number) => {
                const t = ((row + 1) + Math.min(.999, (row % 2 ? STRIDE_US - us : us) / STRIDE_US)) * 16;
                return manchester ? bits[t >> 1]! ^ (t & 1) : bits[Math.floor(t)]!;
            };
            const seen = picture((row, us) => 100 * (at(row, us) + (at(row - 1, us) + at(row + 1, us)) / 2));
            const lock = new OpticalLock(STRIDE_US);
            for (let look = 0; look < 20; look++) {
                lock.observe(typeof seen === 'number' ? seen : null);
                expect(lock.state, String(seen)).not.toBe('Tracking');
            }
        }
    });

    it('takes a stroke near full scale for what it is', () => {
        for (const [stroke, us] of [[190, 237], [210, 300], [230, 300], [190, 400]] as const) {
            const seen = read({ stroke, duty: .5, blinks: 4 }, us);
            if (typeof seen === 'number') expect(Math.abs(seen - us / ANTIPHASE_US)).toBeLessThan(.12);
        }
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
