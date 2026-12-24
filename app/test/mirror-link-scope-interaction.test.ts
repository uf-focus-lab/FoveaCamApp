// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from '@modules/mirror-link/contract';
import { compassStep, movedMarkers, repeatScopeWindows, scopeDragPatch, scopeMarkers, snapshotScopeProfile } from '@modules/mirror-link/scope-interaction';
import { sweepUs } from '@modules/mirror-link/scan';
import { appliedScan, eyeScanPlan, nominalScan, scanScope } from '@modules/mirror-link/scan-program';
const idleScope = (p: ScanProfile) => scanScope(nominalScan(eyeScanPlan(p)), false);
const profile = (patch: Partial<ScanProfile> = {}): ScanProfile => ({ ...DEFAULT_SCAN_PROFILE, ...patch });
describe('scope exposure editing', () => {
  it('snapshots the getter-only session proxy without sharing its window', () => {
    const backing = profile({ scan_mode: 'sawtooth', scan_hz: 20, saw_window: [.05, .95] });
    const proxy = new Proxy({} as ScanProfile, { get: (_, key) => backing[key as keyof ScanProfile] });
    const snapshot = snapshotScopeProfile(proxy);
    backing.saw_window[0] = .2;
    expect(snapshot.scan_hz).toBe(20);
    expect(snapshot.saw_window[0]).toBe(.05);
  });
  it('keeps Ring exposure fixed for one orbit out of each two-orbit frame', () => {
    const ring = profile({ scan_mode: 'ellipse', scan_hz: 50 });
    expect(scopeMarkers(idleScope(ring))).toEqual([{ tOffsetUs: 0, pulseUs: 20000 }]);
    for (const edge of ['start', 'end', 'body'] as const) expect(scopeDragPatch(ring, 0, edge, 4000, 20000)).toEqual({});
  });
  it("places the Sawtooth window as fractions of the planner's sweep, which excludes the return", () => {
    const before = profile({ scan_mode: 'sawtooth', scan_hz: 50, saw_window: [.1, .6] });
    const sweep = sweepUs(50) - 2000;
    const drawn = appliedScan(eyeScanPlan(before), { periodUs: sweepUs(50), rows: 1, rowUs: sweep, turnUs: 0, backUs: 2000,
      sweeps: [{ startUs: 0, lengthUs: sweep }], validFraction: sweep / sweepUs(50), fastest: true });
    expect(scopeMarkers(scanScope(drawn, true))).toEqual([{ tOffsetUs: .1 * sweep, pulseUs: .5 * sweep }]);
    expect(scopeDragPatch(before, 0, 'body', -.2 * sweep, sweep)).toEqual({ saw_window: [0, .5] });
    expect(scopeDragPatch(before, 0, 'start', .05 * sweep, sweep).saw_window?.[0]).toBeCloseTo(.15);
  });
  it('draws a dragged window where the plan of the edit will put it', () => {
    const before = profile({ scan_mode: 'sawtooth', scan_hz: 50, saw_window: [.1, .6] });
    const drawn = idleScope(before);
    for (const edge of ['body', 'start', 'end'] as const) {
      const patch = scopeDragPatch(before, 0, edge, 1500, sweepUs(50));
      const [moved] = movedMarkers(scopeMarkers(drawn), before, patch, sweepUs(50));
      const [planned] = scopeMarkers(idleScope({ ...before, ...patch }));
      expect(moved!.tOffsetUs).toBeCloseTo(planned!.tOffsetUs, 6);
      expect(moved!.pulseUs).toBeCloseTo(planned!.pulseUs, 6);
    }
    expect(movedMarkers(scopeMarkers(drawn), before, {}, sweepUs(50))).toEqual(scopeMarkers(drawn));
  });
  it('clips the window to the sweep and rejects invalid movement', () => {
    const before = profile({ scan_mode: 'sawtooth', saw_window: [0, .6] });
    expect(scopeDragPatch(before, 0, 'end', 1e8, 18000).saw_window).toEqual([0, 1]);
    expect(scopeDragPatch(before, 0, 'start', NaN, 18000)).toEqual({});
    expect(scopeDragPatch(before, 0, 'end', -1e8, 18000).saw_window).toEqual([0, .005]);
  });
  it('gives a Timed camera the first window on every Snake batch', () => {
    const snake = profile({ scan_mode: 'zigzag', zigzag_rows: 8, zigzag_batch_rows: 3 });
    const timed = scopeMarkers(idleScope(snake), true);
    expect(timed).toHaveLength(3);
    expect(new Set(timed.map(m => m.pulseUs)).size).toBe(1);
    expect(timed.map(m => m.tOffsetUs)).toEqual(scopeMarkers(idleScope(snake)).map(m => m.tOffsetUs));
  });
  it('derives all visible repetitions for large period ratios rather than a fixed cycle list', () => {
    const shown = repeatScopeWindows([{ tOffsetUs: 100, pulseUs: 200 }], 1000, [-100000, 300000]);
    expect(shown).toHaveLength(400);
    expect(shown[0].cycle).toBe(-100);
    expect(shown.at(-1)?.cycle).toBe(299);
  });
  it('shows exposures that cross the cycle boundary', () => {
    const shown = repeatScopeWindows([{ tOffsetUs: 18000, pulseUs: 5000 }], 20000);
    expect(shown).toContainEqual({ index: 0, start: -2000, end: 3000, cycle: -1 });
    expect(shown).toContainEqual({ index: 0, start: 18000, end: 23000, cycle: 0 });
  });
});
describe('compass direction', () => {
  it('keyboard arrows return fractional angles to whole degrees, modifiers retain fine adjustment', () => {
    expect(compassStep(23.4, 1)).toBe(24);
    expect(compassStep(23.6, 1)).toBe(24);
    expect(compassStep(23.4, -1)).toBe(23);
    expect(compassStep(-46.9, 1)).toBe(-46);
    expect(compassStep(23.4, 1, true)).toBeCloseTo(23.5);
    expect(compassStep(180, 1)).toBe(-179);
  });
});
