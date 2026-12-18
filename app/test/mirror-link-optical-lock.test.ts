import { expect, it } from 'vitest';
import { makeMat } from '@lib/mat';
import { createPhaseKernel, rowMismatch } from '../modules/mirror-link/optical-detector';
import { OpticalLock } from '../modules/mirror-link/optical-lock';

it.each([-205, -103, 0, 108, 220])('acquires a %i us seed and follows fractional drift', seed => {
    const pll = new OpticalLock(5120);
    for (let cycle = 0; cycle < 240; cycle++) {
        const target = seed + cycle * .37;
        const error = pll.offsetNs / 1000 - target;
        const cost = -2 + Math.log1p((error / 40) ** 2) * .30 + .001 * Math.sin(cycle);
        expect(Math.abs(pll.observe(cycle, cost))).toBeLessThanOrEqual(300000);
        if (cycle > 85) {
            expect(pll.state).toBe('Tracking');
            expect(Math.abs(error)).toBeLessThan(10);
        }
    }
    expect(pll.driftNs).toBeCloseTo(370,-2);
});

it('rejects missing, repeated and featureless measurements', () => {
    const pll = new OpticalLock(5120);
    expect(pll.observe(0, null)).toBe(0);
    expect(pll.state).toBe('No signal');
    expect(pll.observe(1, -1)).toBe(60000);
    expect(pll.observe(1, -2)).toBe(0);
    for (let i = 2; i < 22; i++) pll.observe(i, -1);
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
            pll.observe(i, cost);
        });
        expect(pll.state).toBe('Tracking');
        expect(pll.offsetNs / 1000).toBeGreaterThan(210);
        expect(pll.offsetNs / 1000).toBeLessThan(220);
        // A skipped cycle invalidates the previous two-sided probe.
        pll.observe(7, -2.2);
        expect(pll.state).toBe('Searching');
        expect(pll.driftNs).toBe(0);
    }
});

it('anchors only to a measured flyback between consecutive frames', async () => {
    const kernel = createPhaseKernel({
        rows: 32, batches: 4, intervalUs: 10_000, wrapUs: 20_000, stacked: true, sampleIndex: 2,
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
    // The next valid flyback includes a 300 us trim.
    expect(await sample(8, 100.3)).toBeNull();
    expect(await sample(9, 110.3)).toBeNull();
    expect(await sample(10, 120.3)).toMatchObject({ values: { cost: null, deviceTimestamp: 120_300_000 } });
});
