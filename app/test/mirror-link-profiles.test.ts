import { describe, it, expect, vi } from 'vitest';
vi.mock('core', () => ({ default: {} }));
vi.mock('serialport', () => ({ SerialPort: { list: async () => [] } }));
import { DEFAULT_SCAN_PROFILE } from '@modules/mirror-link/contract';
import { normalizeScanHz, normalizeScanProfile, splitScanProfiles } from '@modules/mirror-link/scan';
import { readPreferences } from '@modules/mirror-link/preferences';

describe('scan profile persistence', () => {
    it('migrates old shared settings into independent copies and defaults to sync', () => {
        const prefs = readPreferences({ scan_hz: 12.3456, scan_phase: 1.23, scan_mode: 'sawtooth', saw_window: [0.1, 0.8] });
        expect(prefs.scan_synced).toBe(true);
        expect(prefs.scan_profiles!.L.scan_hz).toBe(12.35);
        expect(prefs.scan_profiles!.R.scan_phase).toBe(1.23);
        prefs.scan_profiles!.L.saw_window[0] = 0.2;
        expect(prefs.scan_profiles!.R.saw_window[0]).toBe(0.1);
        expect(readPreferences({}).scan_profiles!.L.scan_hz).toBe(50);
    });
    it('round-trips every eye setting and sanitizes corrupt stored values', () => {
        const shared = splitScanProfiles({ ...DEFAULT_SCAN_PROFILE, scan_hz: 41.1, scan_phase: 2.3 });
        shared.R = { ...shared.R, scan_hz: 78.9, scan_mode: 'sawtooth', scan_axis_deg: 33, saw_window: [0.2, 0.7] };
        const prefs = readPreferences(JSON.parse(JSON.stringify({ scan_synced: false, scan_profiles: shared })));
        expect(prefs.scan_synced).toBe(false);
        expect(prefs.scan_profiles).toEqual(shared);
        const invalid = normalizeScanProfile({ scan_hz: NaN, saw_window: 'broken', scan_phase: Infinity }, DEFAULT_SCAN_PROFILE);
        expect(invalid.scan_hz).toBe(50);
        expect(invalid.saw_window).toEqual([0, 1]);
        expect(invalid.scan_phase).toBe(0);
        expect(normalizeScanHz(33.3333333)).toBe(33.33);
    });
    it('reads retired patterns and fields as the defaults', () => {
        const prefs = readPreferences({ scan_profiles: { L: { scan_mode: 'triangle', scan_fourier: { periodUs: 1 } }, R: {} } });
        expect(prefs.scan_profiles!.L.scan_mode).toBe(DEFAULT_SCAN_PROFILE.scan_mode);
        expect('scan_fourier' in prefs.scan_profiles!.L).toBe(false);
        expect('scan_invert' in readPreferences({ scan_invert: true })).toBe(false);
        expect('saw_return_us' in readPreferences({ scan_profiles: { L: { saw_return_us: 1500 }, R: {} } }).scan_profiles!.L).toBe(false);
    });
});
