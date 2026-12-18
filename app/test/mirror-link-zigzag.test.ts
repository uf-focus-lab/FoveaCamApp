import { describe, expect, it } from 'vitest';
import { DEFAULT_SCAN_PROFILE } from '@modules/mirror-link/contract';
import { eyeScanPlan, planOffsetAt, planPath, planWindowPaths, scanProgram } from '@modules/mirror-link/scan-program';
import { rasterTiming, rasterMarkers } from '@modules/mirror-link/raster-timing';

const profile = {
    ...DEFAULT_SCAN_PROFILE, scan_mode: 'zigzag' as const,
    zigzag_period_us: 5500, zigzag_row_duration_us: 1000, zigzag_row_blank_us: 200, zigzag_flyback_blank_us: 700,
    zigzag_rows: 4, zigzag_amp_x: 2, zigzag_amp_y: 1,
};

it.each([0, 1, 2, 3, 13, 32, 64, 128, 255, 256])('derives cadence from actual shutter edges at %i rows per exposure', batch => {
    const p = { ...profile, zigzag_rows: 256, zigzag_batch_rows: batch };
    const clock = rasterTiming(p);
    const markers = rasterMarkers(p);
    const ends = markers.map(m => m.tOffsetUs + m.pulseUs);
    const gaps = ends.map((t, i) => (ends[i + 1] ?? ends[0] + clock.periodUs) - t);
    expect(markers).toHaveLength(Math.ceil(256 / (batch || 256)));
    expect(Math.min(...gaps)).toBe(clock.minEndSpacingUs);
    expect(markers.at(-1)!.tOffsetUs + clock.wrapUs).toBe(clock.periodUs);
    expect(ends.at(-1)).toBe(clock.periodUs - p.zigzag_flyback_blank_us - p.zigzag_row_blank_us);
});

describe('MirrorLink Snake', () => {
    it('matches raster row and return boundaries with constant-velocity active motion', () => {
        const plan = eyeScanPlan(profile), at = (t: number) => planOffsetAt(plan, t);
        const ax = 2 * Math.PI / 180, ay = Math.PI / 180;
        expect(plan.periodUs).toBe(5500);
        for (const [row, t] of [0, 1200, 2400, 3600].entries()) {
            const direction = row % 2 ? -1 : 1;
            expect(at(t).x).toBeCloseTo(-direction * ax, 12);
            expect(at(t + 500).x).toBeCloseTo(0, 12);
            expect(at(t + 1000).x).toBeCloseTo(direction * ax, 12);
            expect(at(t + 500).y).toBeCloseTo(ay * (2 * row / 3 - 1), 12);
            expect((at(t + 0.01).x - at(t).x) / 0.01).toBeCloseTo((at(t).x - at(t - 0.01).x) / 0.01, 8);
        }
        expect(at(5500).x).toBeCloseTo(at(0).x, 12);
        expect(at(5500).y).toBeCloseTo(at(0).y, 12);
        expect(plan.windows).toEqual([{ tOffsetUs: 0, pulseUs: 4600 }]);
        const zone = planPath(plan, 2);
        expect(zone.zone).toBe(true);
        expect(Math.max(...zone.offsets.map(o => Math.abs(o.x)))).toBeCloseTo(ax, 12);
        expect(planWindowPaths(plan, 2)).toEqual([]);
    });

    it('hands the kernel the profile timing as a snake shape', () => {
        const plan = eyeScanPlan(profile);
        expect(scanProgram(plan, { x: .1, y: -.2 })).toEqual({
            shape: { kind: 'snake', rows: 4, rowUs: 1000, blankUs: 200, flybackUs: 700, ampXRad: 2 * Math.PI / 180, ampYRad: Math.PI / 180 },
            center: { angles: { x: .1, y: -.2 } },
        });
    });

    it('delays the whole cycle by coarse rows plus a fraction of a row stride', () => {
        const phased = { ...profile, zigzag_row_phase: 1, zigzag_phase: Math.PI };
        expect(eyeScanPlan(phased).phaseUs).toBe(1800);
        expect(eyeScanPlan(phased).shape).toEqual(eyeScanPlan(profile).shape);
    });
});
