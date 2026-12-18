import { describe, expect, it, vi } from 'vitest';
vi.mock('core', () => ({ default: {} }));
vi.mock('serialport', () => ({ SerialPort: { list: async () => [] } }));
import { DEFAULT_SCAN_PROFILE } from '@modules/mirror-link/contract';
import { buildEyeScan, compileEyeScanWaveform, eyeScanWaveformKey, freezeEyeScan } from '@modules/mirror-link/independent-scan';
import { profilePath, profilePhaseRad, profileWindowMarkers, profileWindowPaths, scanDefinition } from '@modules/mirror-link/scan-definition';
import { rasterTiming, rasterMarkers } from '@modules/mirror-link/raster-timing';
import { scheduleStartNs } from '@modules/mirror-link/scan';
import { channels, dac2volt } from '@lib/controller-codec';

const profile = {
    ...DEFAULT_SCAN_PROFILE, scan_mode: 'zigzag' as const,
    zigzag_period_us: 5500, zigzag_row_duration_us: 1000, zigzag_row_blank_us: 200, zigzag_flyback_blank_us: 700,
    zigzag_rows: 4, zigzag_amp_x: 2, zigzag_amp_y: 1,
};
const volts = (o: { x: number; y: number }) => ({ left: { x: 30 * o.x, y: 20 * o.y }, right: o });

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
        const d = scanDefinition(profile), at = (t: number) => d.offsetAt(t / d.periodUs);
        const ax = 2 * Math.PI / 180, ay = Math.PI / 180;
        expect(d.periodUs).toBe(5500);
        for (const [row, t] of [0, 1200, 2400, 3600].entries()) {
            const direction = row % 2 ? -1 : 1;
            expect(at(t).x).toBeCloseTo(-direction * ax, 12);
            expect(at(t + 500).x).toBeCloseTo(0, 12);
            expect(at(t + 1000).x).toBeCloseTo(direction * ax, 12);
            expect(at(t + 500).y).toBeCloseTo(ay * (2 * row / 3 - 1), 12);
            expect((at(t + 0.01).x - at(t).x) / 0.01).toBeCloseTo((at(t).x - at(t - 0.01).x) / 0.01, 8);
        }
        expect(at(5500)).toEqual(at(0));
        expect(profilePath(profile, 2).offsets).toContainEqual(at(3600));
        const raw = profileWindowMarkers(profile);
        expect(raw).toEqual([{ tOffsetUs: 0, pulseUs: 4600 }]);
        expect(profileWindowPaths(profile, raw, 2)[0]).toContainEqual(at(1200));
    });

    it('preserves exact active boundaries and reports time and voltage envelope overruns', () => {
        const b = buildEyeScan('L', profile, volts, 9000, { uniform: true });
        expect(b.compilation).toMatchObject({ authoring: 'zigzag-piecewise', backend: 'cubic-bezier' });
        expect(b.spec.cubic).toBe(true);
        expect(b.spec.uniform).toBeUndefined();
        expect(b.spec.samples).toHaveLength(16);
        expect(b.spec.samples.at(-1)!.tOffsetUs).toBe(5500);
        for (let i = 0; i < b.spec.samples.length; i += 2) {
            const start = b.spec.samples[i]!, end = b.spec.samples[i + 1]!;
            const next = b.spec.samples[(i + 2) % b.spec.samples.length]!;
            expect(end.tOffsetUs).toBeGreaterThan(start.tOffsetUs);
            expect(end.tOffsetUs % b.spec.periodUs).toBe(next.tOffsetUs);
            expect(end.right).toEqual(next.left);
        }
        expect(b.spec.samples.map(s => s.tOffsetUs)).toEqual(expect.arrayContaining([0, 1000, 1200, 4600]));
        expect(b.spec.markers).toEqual([{ tOffsetUs: 0, pulseUs: 4600, cameras: ['L'] }]);
        expect(b.overrun).toBe(true);
        expect(() => buildEyeScan('L', profile, volts, null, { voltageLimit: 0.5 })).toThrow(/voltage exceeds/);
        expect(() => buildEyeScan('L', profile, volts, null, { maxSlewVoltsPerMs: 0.5 })).toThrow(/voltage slew limit/);
    });

    it('uses ceil(rows / batch) exposures, allows a short final batch and checks the marker budget', () => {
        const batched = { ...profile, zigzag_batch_rows: 3 };
        expect(profileWindowMarkers(batched)).toEqual([
            { tOffsetUs: 0, pulseUs: 3400 }, { tOffsetUs: 3600, pulseUs: 1000 },
        ]);
        expect(buildEyeScan('L', batched, volts, 3400).overrun).toBe(true);
        expect(buildEyeScan('L', { ...profile, zigzag_rows: 256, zigzag_batch_rows: 1 }, volts)
            .spec.markers).toHaveLength(256);
        expect(eyeScanWaveformKey(batched)).toEqual(eyeScanWaveformKey(profile));
    });

    it('rejects position jumps at a zero blank, and stops at continuous zero-blank reversals', () => {
        const noTurn = { ...profile, zigzag_row_blank_us: 0 };
        expect(profileWindowMarkers(noTurn)).toEqual([{ tOffsetUs: 0, pulseUs: 4000 }]);
        expect(() => buildEyeScan('L', noTurn, volts)).toThrow(/nonzero row blank/);
        const noGaps = { ...noTurn, zigzag_flyback_blank_us: 0, zigzag_amp_y: 0, zigzag_period_us: 4000 };
        const d = scanDefinition(noGaps), at = (t: number) => d.offsetAt(t / d.periodUs);
        expect(at(1000).x - at(999.999).x).toBeCloseTo(0, 11);
        expect(at(1000).x - at(1000.001).x).toBeCloseTo(0, 11);
        expect(buildEyeScan('L', noGaps, volts).spec.periodUs).toBe(4000);
        expect(() => buildEyeScan('L', { ...noGaps, zigzag_rows: 3 }, volts)).toThrow(/nonzero final blank/);
    });

    it('bounds excursions during a long return and leaves room for 256 low-amplitude rows', () => {
        const longReturn = scanDefinition({ ...profile, zigzag_flyback_blank_us: 100_000 });
        const ax = 2 * Math.PI / 180;
        for (let i = 0; i < 100; i++) expect(Math.abs(longReturn.offsetAt(i / 100).x)).toBeLessThan(ax * 1.3);
        const many = { ...profile, zigzag_rows: 256, zigzag_amp_x: 0.01, zigzag_amp_y: 0.01 };
        const b = buildEyeScan('L', many, volts);
        expect(b.spec.samples.length).toBeLessThanOrEqual(2048);
        expect(b.compilation.estimatedMaxErrorVolts).toBeLessThanOrEqual(0.003);
    });

    it.each([8000, 14000])('fits a 64-row calibrated-scale waveform with a %i µs sweep', duration => {
        const waveform = (rows: number) => compileEyeScanWaveform('L', {
            ...profile, zigzag_rows: rows, zigzag_row_duration_us: duration,
            zigzag_row_blank_us: 2000, zigzag_flyback_blank_us: 32000,
            zigzag_period_us: rows * (duration + 2000) + 32000,
            zigzag_amp_x: 0.96, zigzag_amp_y: 0.84,
        }, ({ x, y }) => {
            const v = { x: x * 930, y: y * 1050 };
            return { left: v, right: v };
        }, { maxSlewVoltsPerMs: 8 });
        const compiled = waveform(64);
        expect(compiled.samples.length).toBeLessThanOrEqual(2048);
        expect(compiled.compilation.estimatedMaxErrorVolts).toBeLessThanOrEqual(compiled.compilation.toleranceVolts);
        expect(compiled.compilation.exposedToleranceVolts).toBe(0.003);
        const dense = waveform(128);
        expect(dense.samples.length).toBeLessThanOrEqual(2048);
        expect(dense.compilation.estimatedMaxErrorVolts).toBeLessThanOrEqual(dense.compilation.toleranceVolts);
    });

    it('fits 256 dense nonlinear rows at nominal exposed-row tolerance', () => {
        const dense = {
            ...profile, zigzag_rows: 256,
            zigzag_row_duration_us: 7200, zigzag_row_blank_us: 120, zigzag_flyback_blank_us: 12_000,
            zigzag_period_us: 1_885_920, zigzag_amp_x: 1.04, zigzag_amp_y: 1.04,
        };
        const mapped = ({ x, y }: { x: number; y: number }) => {
            const v = { x: 1240 * x + 1500 * x * x, y: 1060 * y + 35 * x };
            return { left: v, right: v };
        };
        const waveform = compileEyeScanWaveform('L', dense, mapped, { maxSlewVoltsPerMs: 8, voltageLimit: 170 });
        expect(waveform.samples.length).toBeLessThanOrEqual(2048);
        expect(waveform.compilation.exposedToleranceVolts).toBe(0.003);
        expect(waveform.compilation).toMatchObject({ backend: 'cubic-bezier', peakSlewVoltsPerMs: expect.any(Number) });
        expect(waveform.compilation.estimatedMaxErrorVolts).toBeLessThanOrEqual(dac2volt(4));
    });

    it('checks the interior slew maximum of a cubic blank transfer', () => {
        const twoRows = { ...profile, zigzag_rows: 2, zigzag_amp_x: 0, zigzag_row_blank_us: 500, zigzag_flyback_blank_us: 2000 };
        // The Y transfer averages about 1.40 V/ms and peaks at about 2.09 V/ms.
        expect(() => compileEyeScanWaveform('L', twoRows, volts, { maxSlewVoltsPerMs: 1.75 })).toThrow(/voltage slew limit/);
        expect(compileEyeScanWaveform('L', twoRows, volts, { maxSlewVoltsPerMs: 2.2 }).compilation)
            .toMatchObject({ backend: 'cubic-bezier', peakSlewVoltsPerMs: expect.closeTo(2.09, 1) });
    });

    it('subdivides an inaccurate fit and freezes the right eye’s quantized cubic voltage trace', () => {
        const mapped = ({ x, y }: { x: number; y: number }) => ({
            left: { x: 0, y: 0 },
            right: { x: 100_000 * x ** 4 + 20 * x + 3, y: 20 * y + 8 },
        });
        const biasVolts = 71.25;
        const built = buildEyeScan('R', profile, mapped, null, { biasVolts, voltageLimit: 120 });
        expect(built.spec.samples.length).toBeGreaterThan(16);
        const frozen = freezeEyeScan('R', built, null, { scope: 'applied-at-freeze', exact_frame_match: false });
        const first = frozen.cubic_voltage_segments![0]!;
        const firstSample = built.spec.samples[0]!;
        const [xp, xn, yp, yn] = channels(firstSample.left, biasVolts, 120);
        expect(first.controls[0]).toEqual({ x: dac2volt(xp - xn), y: dac2volt(yp - yn) });
        const t = first.end_us / 2;
        // At the midpoint the four Bernstein weights are 1, 3, 3, 1 over 8.
        const [a, b, c, d] = first.controls;
        const center = (a.x + 3 * b.x + 3 * c.x + d.x) / 8;
        expect(frozen.voltage_samples.find(p => p.t_offset_us === t)!.x).toBeCloseTo(center, 12);
        expect(frozen.scope.points.find(p => p.tOffsetUs === t)!.x).toBeCloseTo(center - built.neutral.x, 12);
    });

    it('delays the whole cycle by coarse rows plus a fraction of a row stride', () => {
        const phased = { ...profile, zigzag_row_phase: 1, zigzag_phase: Math.PI };
        expect(scheduleStartNs(0n, 0n, profile.zigzag_period_us, profilePhaseRad(phased))).toBe(1800000n);
        expect(eyeScanWaveformKey(phased)).toEqual(eyeScanWaveformKey(profile));
        expect(buildEyeScan('L', phased, volts).spec).toEqual(buildEyeScan('L', profile, volts).spec);
    });
});
