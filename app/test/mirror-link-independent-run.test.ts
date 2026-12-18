import { describe, it, expect, vi } from 'vitest';
vi.mock('core', () => ({ default: {} }));
vi.mock('serialport', () => ({ SerialPort: { list: async () => [] } }));
import { DEFAULT_SCAN_PROFILE } from '@modules/mirror-link/contract';
import { ellipseFourier } from '@modules/mirror-link/periodic';
import { splitScanProfiles } from '@modules/mirror-link/scan';
import { buildEyeScan, IndependentScanRun, type EyeTrajectory, type IndependentScanHooks, type ScanSide } from '@modules/mirror-link/independent-scan';
import type { TrajectoryFrameOutcome } from '@orchestrator/controller';
function gate() { let resolve!: () => void; return { promise: new Promise<void>(r => resolve = r), open: () => resolve() }; }
function harness() {
    const profiles = splitScanProfiles({ ...DEFAULT_SCAN_PROFILE, scan_hz: 10 });
    const pulses: Partial<Record<ScanSide, number>> = {};
    const trajectories: Array<EyeTrajectory & {
        emit(f: Partial<TrajectoryFrameOutcome>): void;
        closes: number;
        side: ScanSide;
    }> = [];
    const frames: Array<{
        side: ScanSide;
        mode: string;
        phase: number;
    }> = [];
    const hooks: IndependentScanHooks = {
        now: () => 1000000000n,
        build: side => buildEyeScan(side, profiles[side], offset => ({ left: offset, right: offset }), pulses[side] ?? null),
        arm: vi.fn(async (side, pulse) => { pulses[side] = pulse; }),
        restore: vi.fn(async () => { }), beforeStart: vi.fn(), changed: vi.fn(), ended: vi.fn(),
        frame: (side, built, f) => frames.push({ side, mode: built.profile.scan_mode, phase: f.marker ?? -1 }),
        open: vi.fn(async (side) => {
            const listeners = new Set<(f: TrajectoryFrameOutcome) => void>();
            const t = {
                side, state: 'ready', closes: 0,
                start: vi.fn(async () => { t.state = 'running'; }), stop: vi.fn(async () => { t.state = 'ready'; }),
                close: vi.fn(async () => { t.state = 'closed'; t.closes++; }),
                onFrame: (fn: (f: TrajectoryFrameOutcome) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
                onStateChange: () => () => { },
                emit: (f: Partial<TrajectoryFrameOutcome>) => listeners.forEach(fn => fn(f as TrajectoryFrameOutcome)),
            };
            trajectories.push(t);
            return t;
        }),
    };
    return { profiles, pulses, hooks, trajectories, frames, run: new IndependentScanRun(hooks) };
}
describe('per-eye scan lifecycle races', () => {
    it('reconciles window edits made while a Timed arm is awaiting', async () => {
        const h = harness(), g = gate();
        h.profiles.L.scan_fourier = ellipseFourier(100_000, 0, 1, 1);
        let first = true;
        h.hooks.arm = vi.fn(async (side, pulse) => { h.pulses[side] = pulse; if (first) {
            first = false;
            await g.promise;
        } });
        const starting = h.run.start(() => false);
        await Promise.resolve();
        h.profiles.L.scan_window = [0, 0.5];
        g.open();
        await starting;
        expect(h.pulses.L).toBe(50000);
        expect(h.run.lanes.L!.built.profile.scan_window).toEqual([0, 0.5]);
        expect(h.run.lanes.L!.built.spec.markers![0]!.pulseUs).toBe(50000);
    });
    it('reconciles Left edits while Right is arming before either table starts', async () => {
        const h = harness(), g = gate();
        h.profiles.L.scan_fourier = ellipseFourier(100_000, 0, 1, 1);
        let blocked = false;
        h.hooks.arm = vi.fn(async (side, pulse) => { h.pulses[side] = pulse; if (side === 'R' && !blocked) {
            blocked = true;
            await g.promise;
        } });
        const starting = h.run.start(() => false);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        h.profiles.L.scan_window = [0, 0.3];
        g.open();
        await starting;
        expect(h.pulses.L).toBe(30000);
        expect(h.run.lanes.L!.built.spec.markers![0]!.pulseUs).toBe(30000);
    });
    it('drains old exposure markers against their originating profile before rearming the changed eye', async () => {
        const h = harness();
        h.profiles.L.scan_mode = 'triangle';
        await h.run.start(() => false);
        const old = h.trajectories[0]!, right = h.trajectories[1]!, g = gate();
        h.hooks.drain = vi.fn(async () => g.promise);
        vi.mocked(h.hooks.arm).mockClear();
        vi.mocked(h.hooks.beforeStart).mockClear();
        h.profiles.L.scan_mode = 'ellipse';
        const updating = h.run.update(() => false);
        await Promise.resolve();
        await Promise.resolve();
        old.emit({ marker: 1, status: 'OK' });
        expect(h.frames).toEqual([{ side: 'L', mode: 'triangle', phase: 1 }]);
        expect(old.closes).toBe(0);
        expect(h.hooks.arm).not.toHaveBeenCalled();
        expect(right.stop).not.toHaveBeenCalled();
        g.open();
        await updating;
        expect(h.hooks.arm).toHaveBeenCalledTimes(1);
        expect(vi.mocked(h.hooks.arm).mock.calls[0]![0]).toBe('L');
        expect(vi.mocked(h.hooks.beforeStart).mock.calls[0]![1]).toEqual(['L']);
        old.emit({ marker: 0, status: 'OK' });
        expect(h.frames).toHaveLength(1);
    });
    it('stops both clocks before waiting for a slow Left exposure drain', async () => {
        const h = harness(), g = gate();
        await h.run.start(() => false);
        h.hooks.drain = vi.fn(async side => { if (side === 'L') await g.promise; });
        const stopping = h.run.stop();
        for (let i = 0; i < 8; i++) await Promise.resolve();
        expect(h.trajectories[0]!.stop).toHaveBeenCalledWith(true);
        expect(h.trajectories[1]!.stop).toHaveBeenCalledWith(true);
        expect(h.trajectories.every(t => t.closes === 0)).toBe(true);
        expect(h.hooks.restore).not.toHaveBeenCalled();
        h.trajectories[0]!.emit({ marker: 0, status: 'OK' });
        h.trajectories[1]!.emit({ marker: 0, status: 'OK' });
        expect(h.frames).toHaveLength(2);
        g.open();
        await stopping;
        expect(h.trajectories.every(t => t.closes === 1)).toBe(true);
        expect(h.hooks.restore).toHaveBeenCalledTimes(1);
    });
    it('still stops Right, drains both and restores when Left STOP rejects', async () => {
        const h = harness();
        await h.run.start(() => false);
        vi.mocked(h.trajectories[0]!.stop).mockRejectedValueOnce(new Error('Left STOP failed'));
        h.hooks.drain = vi.fn(async () => {});
        await expect(h.run.stop()).rejects.toThrow('Left STOP failed');
        expect(h.trajectories[1]!.stop).toHaveBeenCalledWith(true);
        expect(h.hooks.drain).toHaveBeenCalledTimes(2);
        expect(h.trajectories.every(t => t.closes === 1)).toBe(true);
        expect(h.hooks.restore).toHaveBeenCalledTimes(1);
    });
    it('restores cameras and closes both lanes when a drain fails', async () => {
        const h = harness();
        await h.run.start(() => false);
        h.hooks.drain = async () => { throw new Error('drain failed'); };
        h.profiles.L.scan_hz = 20;
        await expect(h.run.update(() => false)).rejects.toThrow('drain failed');
        expect(h.hooks.restore).toHaveBeenCalled();
        expect(h.trajectories.every(t => t.closes === 1)).toBe(true);
    });
});
