import { expect, it } from 'vitest';
import { makeMat } from '@lib/mat';
import { createPhaseKernel, rowMismatch } from '../modules/mirror-link/optical-detector';
import { OpticalLock, phaseSamplingPlan } from '../modules/mirror-link/optical-lock';
import { appliedScan, eyeScanPlan, nominalTiming } from '../modules/mirror-link/scan-program';
import { mirrorLink } from '../modules/mirror-link/contract';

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
    const opens = Array.from({ length: 4 }, (_, n) => scan.windows.map((w, k) => ({ us: 1e6 + n * scan.periodUs + w.tOffsetUs, k })))
        .flat().sort((a, b) => a.us - b.us);
    const sampled: number[] = [];
    for (const [i, { us, k }] of opens.entries())
        if (await kernel.process({ L: { seq: i + 1, deviceTimestamp: us * 1000 + (i % 3) * 100_000, mat } })) sampled.push(k);
    // Once a pattern, where the central rows of the stack are fresh.
    expect(sampled.length).toBeGreaterThanOrEqual(3);
    expect(new Set(sampled).size).toBe(1);
    if (params.stacked) expect(sampled[0]).toBe(Math.floor(batches * .8));
});

it.each([-205, -103, 0, 108, 220])('acquires a %i us seed and follows fractional drift', seed => {
    const pll = new OpticalLock(5120);
    for (let cycle = 0; cycle < 240; cycle++) {
        const target = seed + cycle * .37;
        const error = pll.offsetNs / 1000 - target;
        const cost = -2 + Math.log1p((error / 40) ** 2) * .30 + .001 * Math.sin(cycle);
        expect(Math.abs(pll.observe(cost))).toBeLessThanOrEqual(300000);
        if (cycle > 85) {
            expect(pll.state).toBe('Tracking');
            expect(Math.abs(error)).toBeLessThan(10);
        }
    }
    expect(pll.driftNs).toBeCloseTo(370,-2);
});

it('rejects missing and featureless measurements', () => {
    const pll = new OpticalLock(5120);
    expect(pll.observe(null)).toBe(0);
    expect(pll.state).toBe('No signal');
    expect(pll.observe(-1)).toBe(60000);
    for (let i = 2; i < 22; i++) pll.observe(-1);
    expect(pll.state).toBe('Out of range');
    expect(pll.offsetNs).toBe(0);
});

it('penalizes displaced opposite strokes in the green channel', () => {
    const pixels = new Uint8Array(400 * 200 * 4);
    const score = () => rowMismatch(pixels,400,200,4,32);
    expect(score()).toBeNull();
    const render = (phase: number) => {
        for (let y = 20; y < 180; y++)
            for (let x = 20; x < 380; x++) {
                const edge = 198 + Math.floor(y / 10) + (Math.floor(y / 5) % 2) * phase;
                pixels[(y * 400 + x) * 4 + 1] = x > edge ? 230 : 75;
            }
        return score();
    };
    const good = render(0);
    expect(good).not.toBeNull();
    expect(render(8)).toBeGreaterThan(good!);
});

it('brackets the portrait minimum measured on the physical rig', () => {
    for (const costs of [
        [-1.4459, -1.6391, -1.7817, -2.0079, -2.0812, -1.7757],
        [-1.7647, -1.9648, -2.1102, -2.3393, -2.4335, -2.1190],
    ]) {
        const pll = new OpticalLock(5120);
        costs.forEach((cost, i) => {
            expect(pll.offsetNs).toBe(i * 60000);
            pll.observe(cost);
        });
        expect(pll.state).toBe('Tracking');
        expect(pll.offsetNs / 1000).toBeGreaterThan(210);
        expect(pll.offsetNs / 1000).toBeLessThan(220);
        // A missing sample restarts the search around the current offset.
        pll.observe(null);
        expect(pll.state).toBe('No signal');
        expect(pll.driftNs).toBe(0);
    }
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
    expect(await sample(10, 120.3)).toMatchObject({ values: { cost: null, deviceTimestamp: 120_300_000 } });
});
