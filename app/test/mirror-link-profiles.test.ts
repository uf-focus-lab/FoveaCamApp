import { describe, it, expect, vi } from 'vitest';
vi.mock('core', () => ({ default: {} }));
vi.mock('serialport', () => ({ SerialPort: { list: async () => [] } }));
import { DEFAULT_SCAN_PROFILE } from '@modules/mirror-link/contract';
import { normalizeScanHz, normalizeScanProfile, splitScanProfiles } from '@modules/mirror-link/scan';
import { readPreferences } from '@modules/mirror-link/preferences';
import { buildEyeScan } from '@modules/mirror-link/independent-scan';
describe('scan profile persistence', () => {
    it('migrates old shared settings into independent copies and defaults to sync', () => {
        const prefs = readPreferences({ scan_hz: 12.3456, scan_phase: 1.23, scan_mode: 'triangle', tri_window_rise: [0.1, 0.8] });
        expect(prefs.scan_synced).toBe(true);
        expect(prefs.scan_profiles!.L.scan_hz).toBe(12.35);
        expect(prefs.scan_profiles!.R.scan_phase).toBe(1.23);
        prefs.scan_profiles!.L.tri_window_rise[0] = 0.2;
        expect(prefs.scan_profiles!.R.tri_window_rise[0]).toBe(0.1);
        expect(readPreferences({}).scan_profiles!.L.scan_hz).toBe(50);
    });
    it('round-trips every eye setting and sanitizes corrupt stored values', () => {
        const shared = splitScanProfiles({ ...DEFAULT_SCAN_PROFILE, scan_hz: 41.1, scan_phase: 2.3 });
        shared.R = { ...shared.R, scan_hz: 78.9, scan_mode: 'sawtooth', scan_axis_deg: 33, scan_exposure_delay_us: 4567, saw_window: [0.2, 0.7] };
        const prefs = readPreferences(JSON.parse(JSON.stringify({ scan_synced: false, scan_profiles: shared })));
        expect(prefs.scan_synced).toBe(false);
        expect(prefs.scan_profiles).toEqual(shared);
        const invalid = normalizeScanProfile({ scan_hz: NaN, scan_window: 'broken', scan_phase: Infinity }, DEFAULT_SCAN_PROFILE);
        expect(invalid.scan_hz).toBe(50);
        expect(invalid.scan_window).toEqual([0, 0.95]);
        expect(invalid.scan_phase).toBe(0);
        expect(normalizeScanHz(33.3333333)).toBe(33.33);
    });
    it('keeps each built marker role and sweep identity despite delay and later UI edits', () => {
        const profile = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle' as const, scan_hz: 10, scan_exposure_delay_us: 100000 };
        const built = buildEyeScan('R', profile, offset => ({ left: offset, right: offset }));
        profile.scan_exposure_delay_us = 0;
        profile.scan_mode = 'ellipse' as 'triangle';
        expect(built.profile.scan_mode).toBe('triangle');
        expect(built.spec.rightOnly).toBe(true);
        expect(built.spec.markers!.map(m => m.cameras)).toEqual([['R'], ['R']]);
        expect(built.spec.markers![0]!.tOffsetUs).toBe(105000);
        expect(built.flips).toEqual([false, true]);
    });
    it('persists signed independent triangle placement and mirrors it only when sync is on', () => {
        const p = normalizeScanProfile({ ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle', tri_window_sync: false,
            scan_exposure_delay_us: -5000, tri_exposure_delay_us: [-15000, 30000] }, DEFAULT_SCAN_PROFILE);
        const built = buildEyeScan('L', p, offset => ({ left: offset, right: offset }));
        // P=40000, default rise=1000, fall=21000; offsets then common -5000.
        expect(built.spec.markers!.map(m => m.tOffsetUs)).toEqual([21000, 6000]);
        expect(built.flips).toEqual([false, true]);
        expect(readPreferences({ scan_profiles: { L: p, R: p } }).scan_profiles!.L.tri_exposure_delay_us).toEqual([-15000, 30000]);
        const synced = normalizeScanProfile({ ...p, tri_window_sync: true }, DEFAULT_SCAN_PROFILE);
        expect(synced.tri_exposure_delay_us).toEqual([-15000, -15000]);
        expect(normalizeScanProfile({ ...p, scan_exposure_delay_us: -9999999 }, DEFAULT_SCAN_PROFILE).scan_exposure_delay_us).toBe(-2000000);
    });
});

describe('triangle sweep allocation', () => {
    it('persists each eye allocation and trigger selection while migrating old symmetric settings', () => {
        const old = readPreferences({ scan_mode: 'triangle' }).scan_profiles!.L;
        expect([old.tri_rise_share, old.tri_trigger_rise, old.tri_trigger_fall]).toEqual([0.5, true, true]);
        const L = { ...old, tri_rise_share: 0.2, tri_trigger_rise: false };
        const R = { ...old, tri_rise_share: 0.8, tri_trigger_fall: false };
        expect(readPreferences({ scan_synced: false, scan_profiles: { L, R } }).scan_profiles).toEqual({ L, R });
    });
    it('disables zero-time triggers and recovers stored profiles with no active trigger', () => {
        const base = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle' as const };
        const zero = normalizeScanProfile({ ...base, tri_rise_share: 0, tri_trigger_fall: false }, base);
        const full = normalizeScanProfile({ ...base, tri_rise_share: 1, tri_trigger_rise: false }, base);
        expect([zero.tri_trigger_rise, zero.tri_trigger_fall]).toEqual([false, true]);
        expect([full.tri_trigger_rise, full.tri_trigger_fall]).toEqual([true, false]);
        const recovered = readPreferences({ tri_trigger_rise: false, tri_trigger_fall: false }).scan_profiles!.L;
        expect(recovered.tri_trigger_rise || recovered.tri_trigger_fall).toBe(true);
    });
    it('keeps falling-only placement and flip identity after ordinal zero and wrapped global delay', () => {
        const p = { ...DEFAULT_SCAN_PROFILE, scan_mode: 'triangle' as const, scan_hz: 10,
            tri_rise_share: 0.25, tri_trigger_rise: false, tri_window_sync: false,
            tri_window_fall: [0.2, 0.6] as [number, number], tri_exposure_delay_us: [111, 20000] as [number, number],
            scan_exposure_delay_us: -150000 };
        const built = buildEyeScan('L', p, o => ({ left: o, right: o }));
        expect(built.raw).toEqual([{ tOffsetUs: 80000, pulseUs: 60000, sweep: 'fall' }]);
        expect(built.spec.markers).toEqual([{ tOffsetUs: 150000, pulseUs: 60000, cameras: ['L'] }]);
        expect(built.flips).toEqual([true]);
        expect(buildEyeScan('L', { ...p, scan_invert: true }, o => ({ left: o, right: o })).flips).toEqual([false]);
        const timed = buildEyeScan('L', p, o => ({ left: o, right: o }), 90000);
        expect(timed.spec.markers![0]!.pulseUs).toBe(90000);
        expect(timed.raw[0]!.sweep).toBe('fall');
    });
});
