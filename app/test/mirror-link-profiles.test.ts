import { describe, it, expect, vi } from 'vitest';
vi.mock('core', () => ({ default: {} }));
vi.mock('serialport', () => ({ SerialPort: { list: async () => [] } }));
import { DEFAULT_SCAN_PROFILE } from '@modules/mirror-link/contract';
import { normalizeScanHz, normalizeScanProfile, splitScanProfiles } from '@modules/mirror-link/scan';
import { readScanProfiles } from '@modules/mirror-link/preferences';

describe('scan profile persistence', () => {
    it('round-trips every eye setting and sanitizes corrupt stored values', () => {
        const shared = splitScanProfiles({ ...DEFAULT_SCAN_PROFILE, scan_hz: 41.1, scan_phase: 2.3 });
        shared.R = { ...shared.R, scan_hz: 78.9, scan_mode: 'sawtooth', scan_axis_deg: 33, saw_window: [0.2, 0.7] };
        const defaults = splitScanProfiles(DEFAULT_SCAN_PROFILE);
        expect(readScanProfiles(JSON.parse(JSON.stringify(shared)), defaults)).toEqual(shared);
        const invalid = normalizeScanProfile({ scan_hz: NaN, saw_window: 'broken', scan_phase: Infinity }, DEFAULT_SCAN_PROFILE);
        expect(invalid.scan_hz).toBe(50);
        expect(invalid.saw_window).toEqual([0, 1]);
        expect(invalid.scan_phase).toBe(0);
        expect(normalizeScanHz(33.3333333)).toBe(33.33);
    });
    it('reads retired patterns and fields as the defaults', () => {
        const defaults = splitScanProfiles(DEFAULT_SCAN_PROFILE);
        const profiles = readScanProfiles({ L: { scan_mode: 'triangle', scan_fourier: { periodUs: 1 } }, R: {} }, defaults);
        expect(profiles.L.scan_mode).toBe(DEFAULT_SCAN_PROFILE.scan_mode);
        expect('scan_fourier' in profiles.L).toBe(false);
        expect('saw_return_us' in readScanProfiles({ L: { saw_return_us: 1500 }, R: {} }, defaults).L).toBe(false);
    });
});
