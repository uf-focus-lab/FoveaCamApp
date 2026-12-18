import { describe, it, expect, vi } from 'vitest';
vi.mock('core', () => ({ default: {} }));
vi.mock('serialport', () => ({ SerialPort: { list: async () => [] } }));
import { compilePeriodic, ellipseFourier, fourierOffset, validateFourierScan } from '@modules/mirror-link/periodic';
import { DEFAULT_SCAN_PROFILE } from '@modules/mirror-link/contract';
import { assembleEyeScan, buildEyeScan, compileEyeScanWaveform, eyeScanScope, eyeScanWaveformKey } from '@modules/mirror-link/independent-scan';
import { readPreferences } from '@modules/mirror-link/preferences';
import { patternOffset, scanAngles, scheduleStartNs } from '@modules/mirror-link/scan';
import { normalizeScanProfile } from '@modules/mirror-link/scan';
import { profilePath, profilePhaseRad, profileWindowPaths } from '@modules/mirror-link/scan-definition';
import { channels, dac2volt } from '@lib/controller-codec';

const identity = (o: { x: number; y: number }) => ({ left: { ...o }, right: { ...o } });
const shape = ellipseFourier(100003, 37, 1, 0.3);
describe('named scan timing', () => {
    it('executes one exposed orbit and one blank orbit on the same clock', () => {
        const p = { ...DEFAULT_SCAN_PROFILE, scan_hz: 3, scan_phase: Math.PI, scan_ratio: 1 };
        const orbitUs = 333_333;
        const b = buildEyeScan('L', p, identity, null, { uniform: true });
        expect(b.spec.periodUs).toBe(2 * orbitUs);
        expect(b.spec.markers).toEqual([{ tOffsetUs: 0, pulseUs: orbitUs, cameras: ['L'] }]);
        expect(scheduleStartNs(0n, 0n, b.spec.periodUs, profilePhaseRad(p))).toBe(166_667_000n);

        const scope = eyeScanScope(b);
        expect(scope.periodUs).toBe(b.spec.periodUs);
        expect(scope.points.find(point => point.tOffsetUs === orbitUs)).toEqual({
            ...scope.points[0], tOffsetUs: orbitUs,
        });
        const quarter = b.spec.samples.findIndex(s => s.tOffsetUs === Math.round(orbitUs / 4));
        expect(quarter).toBeGreaterThan(0);
        const blankQuarter = b.spec.samples[quarter + b.spec.samples.length / 2]!;
        expect(blankQuarter.left.x).toBeCloseTo(b.spec.samples[quarter]!.left.x, 6);
        expect(blankQuarter.left.y).toBeCloseTo(b.spec.samples[quarter]!.left.y, 6);
        const path = profilePath(p, 64);
        expect(path.offsets.slice(0, 32)).toEqual(path.offsets.slice(32));
        const [window] = profileWindowPaths(p, b.raw, 64);
        expect(window!.at(-1)).toEqual(window![0]);
    });

    it.each(['zigzag', 'sawtooth'] as const)('wraps %s trigger-only delay without changing its waveform', scan_mode => {
        const p = { ...DEFAULT_SCAN_PROFILE, scan_mode };
        const waveform = compileEyeScanWaveform('R', p, identity);
        const before = assembleEyeScan('R', p, waveform);
        const delayed = { ...p, alternating: scan_mode === 'sawtooth', snake_control_delay_us: -1000, saw_control_delay_us: -1000 - before.raw[0]!.tOffsetUs };
        const after = assembleEyeScan('R', delayed, waveform);
        expect(eyeScanWaveformKey(delayed)).toEqual(eyeScanWaveformKey(p));
        expect(after.spec.samples).toBe(before.spec.samples);
        expect(after.raw).toEqual(before.raw);
        expect(after.spec.markers).toEqual([{
            tOffsetUs: waveform.periodUs - 1000, pulseUs: before.raw[0]!.pulseUs, cameras: ['R'],
        }]);
        expect(eyeScanScope(after).markers[0]?.tOffsetUs).toBe(waveform.periodUs - 1000);
    });
});
describe('periodic angular authoring', () => {
    it('represents the ellipse exactly as one vector harmonic, with wrap independent of epoch phase', () => {
        for (const phase of [-0.7, 0, 0.125, 0.99, 2.25]) {
            const actual = fourierOffset(shape, phase), expected = patternOffset('ellipse', phase, 37, 1, 0.3);
            expect(actual.x).toBeCloseTo(expected.x, 12);
            expect(actual.y).toBeCloseTo(expected.y, 12);
        }
        const p = { ...DEFAULT_SCAN_PROFILE, scan_fourier: shape, scan_phase: Math.PI };
        const phased = buildEyeScan('L', p, identity), zero = buildEyeScan('L', { ...p, scan_phase: 0 }, identity);
        expect(phased.spec).toEqual(zero.spec);
        expect(scheduleStartNs(0n, 0n, shape.periodUs, p.scan_phase)).toBe(BigInt(Math.round(shape.periodUs / 2)) * 1000n);
    });
    it('accepts independent vector harmonics and rejects malformed coefficients and excessive orders', () => {
        const s = structuredClone(shape);
        s.harmonics.push({ k: 3, cos: { x: 0.002, y: -0.004 }, sin: { x: 0.001, y: 0.003 } });
        const at0 = fourierOffset(s, 0);
        expect(at0.x).toBeCloseTo(shape.harmonics[0]!.cos.x + 0.002, 12);
        for (const bad of [{ ...s, version: 2 }, { ...s, periodUs: NaN }, { ...s, harmonics: [s.harmonics[0], s.harmonics[0]] }, { ...s, dc: { x: Infinity, y: 0 } }])
            expect(() => validateFourierScan(bad)).toThrow();
        expect(() => validateFourierScan({ ...s, harmonics: [{ k: 65, cos: { x: 0, y: 0 }, sin: { x: 0, y: 0 } }] })).toThrow();
        expect(() => normalizeScanProfile({ ...DEFAULT_SCAN_PROFILE, scan_fourier: { ...s, version: 2 } }, DEFAULT_SCAN_PROFILE)).toThrow();
        expect(readPreferences({ scan_fourier: { ...s, version: 2 } }).scan_profiles!.L.scan_fourier).toBeNull();
    });
    it('persists independent shapes without coefficient aliasing and migrates legacy profiles unchanged', () => {
        const stored = readPreferences({ scan_profiles: { L: { ...DEFAULT_SCAN_PROFILE, scan_fourier: shape }, R: { ...DEFAULT_SCAN_PROFILE } } });
        expect(stored.scan_profiles!.L.scan_fourier).toEqual(shape);
        expect(stored.scan_profiles!.R.scan_fourier).toBeNull();
        stored.scan_profiles!.L.scan_fourier!.dc.x = 99;
        expect(shape.dc.x).toBe(0);
        expect(readPreferences({ scan_mode: 'triangle', scan_hz: 10 }).scan_profiles!.L.scan_hz).toBe(10);
    });
});

describe('host calibrated compilation', () => {
    it('publishes scope voltage relative to the settled neutral, retaining saw retrace and marker edges', () => {
        const volts = (o: { x: number; y: number }) => ({ left: { x: 10 + o.x * 50, y: -4 + o.y * 40 }, right: { x: -3 + o.x * 30, y: 8 + o.y * 60 } });
        const p = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'sawtooth' as const, scan_hz: 10 };
        const built = buildEyeScan('R', p, volts), scope = eyeScanScope(built);
        expect(scope.neutral).toEqual({ x: -3, y: 8 });
        expect(scope.points.at(-1)!.tOffsetUs).toBe(99999);
        expect(scope.points[0]!.y).toBeCloseTo(built.spec.samples[0]!.right.y - 8, 12);
        expect(scope.points.some(p => p.tOffsetUs === built.raw[0]!.tOffsetUs)).toBe(true);
        expect(scope.points.length).toBeLessThanOrEqual(built.spec.samples.length + 2);
        const zero = eyeScanScope(buildEyeScan('R', { ...p, scan_amp: 0 }, volts));
        expect(zero.points.every(p => p.x === 0 && p.y === 0)).toBe(true);
    });
    it('retains every calibrated H64 cubic knot instead of aliasing the generated H192 voltage component', () => {
        const custom = ellipseFourier(100000, 0, 1, 1);
        custom.harmonics = [{ k: 64, cos: { x: 0.01, y: 0 }, sin: { x: 0, y: 0.007 } }];
        const b = buildEyeScan('L', { ...DEFAULT_SCAN_PROFILE, scan_fourier: custom },
            o => identity({ x: 150000 * o.x ** 3, y: 8 * o.y }), null, { uniform: true });
        const scope = eyeScanScope(b);
        expect(b.spec.samples.length).toBeGreaterThan(512);
        const plotted = new Map(scope.points.map(p => [p.tOffsetUs, p]));
        for (const sample of b.spec.samples) {
            expect(plotted.get(sample.tOffsetUs)?.x).toBeCloseTo(sample.left.x - b.neutral.x, 12);
            expect(plotted.get(sample.tOffsetUs)?.y).toBeCloseTo(sample.left.y - b.neutral.y, 12);
        }
        const interior = b.spec.samples.find(s => s.tOffsetUs > 120 && s.tOffsetUs < 230)!;
        const lostBy256Grid = 0.15 * (1 - interior.tOffsetUs / Math.round(custom.periodUs / 256));
        expect(Math.abs(interior.left.x - lostBy256Grid)).toBeGreaterThan(0.005);
        expect(plotted.has(interior.tOffsetUs)).toBe(true);
    });
    it('assembles timing-only edits without recalibrating or changing the voltage sample array', () => {
        const volts = vi.fn(identity);
        const base = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle' as const };
        const waveform = compileEyeScanWaveform('L', base, volts);
        const calls = volts.mock.calls.length;
        const edited = { ...base, scan_window: [0.1, 0.6] as [number, number], tri_window_sync: false,
            tri_window_rise: [0.15, 0.7] as [number, number], tri_exposure_delay_us: [-3000, 7000] as [number, number],
            scan_exposure_delay_us: -500, scan_phase: 1.2 };
        expect(eyeScanWaveformKey(edited)).toEqual(eyeScanWaveformKey(base));
        const built = assembleEyeScan('L', edited, waveform, 4000);
        expect(volts.mock.calls.length).toBe(calls);
        expect(built.spec.samples).toBe(waveform.samples);
        expect(built.spec.markers![0]!.pulseUs).toBe(4000);
    });
    it('corrects triangle interiors through inverse triangulation and nonlinear per-eye A2V', () => {
        const volts = (offset: { x: number; y: number }) => {
            const a = scanAngles({ x: 0.2, y: -0.1 }, offset, 200, 600, 0.002);
            return { left: { x: a.l.x * 40 + a.l.x ** 3 * 5000, y: 30 * a.l.y }, right: { x: 35 * a.r.x + a.r.x ** 3 * 3000, y: 32 * a.r.y } };
        };
        const p = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle' as const, scan_hz: 10, scan_amp: 2 };
        const b = buildEyeScan('L', p, volts);
        const center = b.spec.samples.find(s => s.tOffsetUs === 50000)!;
        expect(center.left.x).toBeCloseTo(volts({ x: 0, y: 0 }).left.x, 12);
        const endpointAverage = (b.spec.samples[0]!.left.x + b.spec.samples.find(s => s.tOffsetUs === 100000)!.left.x) / 2;
        expect(Math.abs(center.left.x - endpointAverage)).toBeGreaterThan(0.1);
        expect(b.compilation.estimatedMaxErrorVolts).toBeLessThanOrEqual(0.003);
        expect(b.spec.periodUs).toBe(200000);
    });
    it('retains exact saw P-1 knot and one tick return while calibrating the ramp', () => {
        const b = buildEyeScan('R', { ...DEFAULT_SCAN_PROFILE, scan_mode: 'sawtooth', scan_hz: 10 }, o => ({ left: o, right: { x: o.y * 40 + o.y ** 2 * 1000, y: o.y } }), null, { uniform: true });
        expect(b.spec.uniform).toBeUndefined();
        expect(b.spec.samples.at(-1)!.tOffsetUs).toBe(99999);
        expect(b.spec.samples.length).toBeGreaterThan(2);
        expect(b.compilation.authoring).toBe('sawtooth-exact');
        expect(b.spec.markers![0]!.tOffsetUs).toBe(5000);
        expect(b.spec.markers![0]!.pulseUs).toBe(89999);
    });
    it('selects compact uniform tables only when enabled, preserving the same corrected samples', () => {
        const p = { ...DEFAULT_SCAN_PROFILE, scan_fourier: shape };
        const compact = buildEyeScan('R', p, identity, null, { uniform: true });
        const fallback = buildEyeScan('R', p, identity);
        expect(compact.spec.uniform).toBe(true);
        expect(fallback.spec.uniform).toBeUndefined();
        expect(compact.spec.samples).toEqual(fallback.spec.samples);
        compact.spec.samples.forEach((s, k) => expect(s.tOffsetUs).toBe(Math.round(k * shape.periodUs / compact.spec.samples.length)));
    });
    it('custom Fourier overrides triangle timing, markers, flip and window geometry for only its eye', () => {
        const p = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle' as const, scan_hz: 10, scan_fourier: shape, scan_window: [0.2, 0.7] as [number, number] };
        const custom = buildEyeScan('L', p, identity), preset = buildEyeScan('R', { ...p, scan_fourier: null }, identity);
        expect(custom.spec.periodUs).toBe(shape.periodUs);
        expect(custom.spec.markers).toHaveLength(1);
        expect(custom.flips).toEqual([false]);
        expect(preset.spec.periodUs).toBe(200000);
        expect(preset.flips).toEqual([false, true]);
        const windows = profileWindowPaths(p, custom.raw, 64);
        const first = fourierOffset(shape, custom.raw[0]!.tOffsetUs / shape.periodUs);
        expect(windows[0]![0]).toEqual(first);
        expect(profilePath(p, 64).closed).toBe(true);
    });
    it('rejects nonfinite and out-of-range custom paths, and reports legacy saturation explicitly', () => {
        expect(() => buildEyeScan('L', { ...DEFAULT_SCAN_PROFILE, scan_fourier: shape }, () => ({ left: { x: NaN, y: 0 }, right: { x: 0, y: 0 } }))).toThrow(/non-finite/);
        const over = () => ({ left: { x: 30, y: 0 }, right: { x: 30, y: 0 } });
        expect(() => buildEyeScan('L', { ...DEFAULT_SCAN_PROFILE, scan_fourier: shape }, over, null, { voltageLimit: 20 })).toThrow(/limit/);
        const legacy = buildEyeScan('L', DEFAULT_SCAN_PROFILE, over, null, { voltageLimit: 20 });
        expect(legacy.compilation.saturated).toBe(true);
        expect(legacy.compilation.maxRequestedVolts).toBe(30);
        expect(legacy.spec.samples[0]!.left.x).toBe(20);
    });
    it('refines nonlinear voltage interpolation and refuses an insufficient budget', () => {
        const options = { periodUs: 100000, offsetAt: (phase: number) => ({ x: Math.cos(phase * 2 * Math.PI), y: 0 }), voltsAt: (o: { x: number; y: number }) => identity({ x: o.x ** 3 * 20, y: 0 }), authoring: 'ellipse-h1' as const, minSamples: 16 };
        const compiled = compilePeriodic(options);
        expect(compiled.samples.length).toBeGreaterThan(16);
        expect(compiled.metadata.estimatedMaxErrorVolts).toBeLessThanOrEqual(0.003);
        // Independent dense reference, including differential DAC quantization.
        let worst = 0;
        for (let t = 0; t < options.periodUs; t += 23) {
            let i = compiled.samples.findIndex(s => s.tOffsetUs > t) - 1;
            if (i < 0) i = compiled.samples.length - 1;
            const a = compiled.samples[i]!, b = compiled.samples[(i + 1) % compiled.samples.length]!;
            const end = i + 1 === compiled.samples.length ? options.periodUs : b.tOffsetUs;
            const f = (t - a.tOffsetUs) / (end - a.tOffsetUs);
            const da = channels(a.left, 90, 170), db = channels(b.left, 90, 170);
            const x = dac2volt(Math.floor(da[0] + f * (db[0] - da[0]))) - dac2volt(Math.floor(da[1] + f * (db[1] - da[1])));
            worst = Math.max(worst, Math.abs(x - options.voltsAt(options.offsetAt(t / options.periodUs)).left.x));
        }
        expect(worst).toBeLessThan(0.011);
        expect(() => compilePeriodic({ ...options, maxSamples: 16 })).toThrow(/interpolation error/);
    });
    it('keeps the exact return knot when refinement consumes the final available sample', () => {
        const P = 100000;
        const compiled = compilePeriodic({ periodUs: P, authoring: 'sawtooth-exact', minSamples: 4, maxSamples: 17,
            toleranceVolts: 0.0015, knotsUs: [P - 1],
            offsetAt: phase => ({ x: phase * P / (P - 1), y: 0 }),
            voltsAt: o => identity({ x: o.x ** 2, y: 0 }),
        });
        expect(compiled.samples).toHaveLength(17);
        expect(compiled.samples.at(-1)!.tOffsetUs).toBe(P - 1);
        expect(compiled.metadata.grid).toBe('piecewise-us');
    });
});

describe('asymmetric triangle compilation', () => {
    it('keeps the exact symmetric reversal on the compact uniform grid', () => {
        const b = buildEyeScan('L', { ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle' }, identity, null, { uniform: true });
        expect(b.spec.uniform).toBe(true);
        expect(b.spec.samples.some(s => s.tOffsetUs === b.spec.periodUs / 2)).toBe(true);
    });
    it('retains full period and exact nonuniform reversal on compact-capable controllers', () => {
        const p = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle' as const, scan_hz: 13.7, tri_rise_share: 0.273 };
        const built = buildEyeScan('L', p, identity, null, { uniform: true });
        const P = 2 * Math.round(1e6 / p.scan_hz), knee = Math.round(P * p.tri_rise_share);
        expect(built.spec.periodUs).toBe(P);
        expect(built.spec.uniform).toBeUndefined();
        expect(built.compilation.backend).toBe('timestamped-lut');
        expect(built.spec.samples.find(s => s.tOffsetUs === knee)!.left.x).toBeCloseTo(p.scan_amp * Math.PI / 180, 12);
        expect(built.raw.map(m => m.pulseUs)).toEqual([Math.round(knee * 0.95) - Math.round(knee * 0.05), Math.round((P - knee) * 0.95) - Math.round((P - knee) * 0.05)]);
        expect(eyeScanWaveformKey(p)).not.toEqual(eyeScanWaveformKey({ ...p, tri_rise_share: 0.5 }));
        expect(eyeScanWaveformKey(p)).toEqual(eyeScanWaveformKey({ ...p, tri_trigger_fall: false }));
    });
    it.each([0, 1])('executes share %s with a distinct one-sided terminal endpoint and no finite reset ramp', share => {
        const p = normalizeScanProfile({ ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle', scan_hz: 10, tri_rise_share: share }, DEFAULT_SCAN_PROFILE);
        expect(() => buildEyeScan('L', p, identity)).toThrow(/firmware 2.5/);
        const b = buildEyeScan('L', p, identity, null, { terminalEndpoint: true, uniform: true });
        expect(b.compilation.resetDurationUs).toBe(0);
        expect(b.spec.samples.at(-1)!.tOffsetUs).toBe(b.spec.periodUs);
        expect(b.spec.samples.at(-1)!.left.x).toBeCloseTo(-b.spec.samples[0]!.left.x, 12);
        expect(b.spec.markers).toHaveLength(1);
        expect(b.raw[0]!.sweep).toBe(share === 0 ? 'fall' : 'rise');
        expect(b.flips).toEqual([share === 0]);
        expect(eyeScanScope(b).points.every(p => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    });
    it('reports the legacy saw reset tick and uses the terminal endpoint only when supported', () => {
        const p = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'sawtooth' as const, scan_hz: 10 };
        const legacy = buildEyeScan('L', p, identity), exact = buildEyeScan('L', p, identity, null, { terminalEndpoint: true });
        expect(legacy.compilation.resetDurationUs).toBe(1);
        expect(legacy.spec.samples.at(-1)!.tOffsetUs).toBe(99999);
        expect(exact.compilation.resetDurationUs).toBe(0);
        expect(exact.spec.samples.at(-1)!.tOffsetUs).toBe(100000);
        expect(exact.raw[0]!.pulseUs).toBe(90000);
    });
});
