// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from '@modules/mirror-link/contract';
import { compassAngle, compassDisplayAngle, compassStep, repeatScopeWindows, scopeDragPatch, scopeMarkers, scopeMarkerName, scopeTimingDiffers, snapshotScopeProfile } from '@modules/mirror-link/scope-interaction';
import { scanDefinition } from '@modules/mirror-link/scan-definition';
const profile = (patch: Partial<ScanProfile> = {}): ScanProfile => ({ ...DEFAULT_SCAN_PROFILE, ...patch });
describe('scope exposure editing', () => {
  it('snapshots the getter-only session proxy without losing mode or frequency', () => {
    const backing=profile({scan_mode:'triangle',scan_hz:20,tri_window_sync:false,tri_window_rise:[.05,.95]});
    const proxy=new Proxy({} as ScanProfile,{get:(_,key)=>backing[key as keyof ScanProfile]});
    const snapshot=snapshotScopeProfile(proxy);
    backing.tri_window_rise[0]=.2;
    expect(snapshot.scan_hz).toBe(20);
    expect(snapshot.tri_window_rise[0]).toBe(.05);
    expect(scopeDragPatch(snapshot,1,'body',-1000).tri_exposure_delay_us).toEqual([0,-1000]);
  });
  it('moves either single-marker edge past its former sweep boundary atomically', () => {
    const before = profile({scan_window:[.1,.5]});
    const patch = scopeDragPatch(before,0,'start',-4000);
    expect(patch.scan_exposure_delay_us).toBe(-2000);
    expect(patch.scan_window).toEqual([0,.6]);
    expect(scopeMarkers({...before,...patch})).toEqual([{tOffsetUs:18000,pulseUs:12000}]);
    expect(before.scan_window).toEqual([.1,.5]);
  });
  it('body dragging retains duration, supports negative offset and period crossing', () => {
    const before=profile({saw_window:[.1,.6],scan_mode:'sawtooth'});
    const patch=scopeDragPatch(before,0,'body',-30000);
    expect(patch.scan_exposure_delay_us).toBe(-30000);
    expect(scopeMarkers({...before,...patch})[0].pulseUs).toBe(scopeMarkers(before)[0].pulseUs);
  });
  it('uses an explicit Fourier period even when retained preset frequency differs', () => {
    const before=profile({scan_mode:'triangle', scan_hz:100, scan_window:[.1,.5], scan_fourier:{version:1, frame:'wide-angular-offset',units:'rad',dc:{x:0,y:0},periodUs:50000, harmonics:[]}});
    expect(scopeMarkers(before)).toEqual([{tOffsetUs:5000,pulseUs:20000}]);
    const patch=scopeDragPatch(before,0,'end',5000);
    expect(patch.scan_window).toEqual([0,.5]);
    expect(patch.scan_exposure_delay_us).toBe(5000);
  });
  it('moves only the chosen triangle window while unsynced', () => {
    const before=profile({scan_mode:'triangle',tri_window_sync:false});
    const patch=scopeDragPatch(before,1,'body',-15000);
    expect(patch.tri_exposure_delay_us).toEqual([0,-15000]);
    expect(patch.tri_window_rise).toBeUndefined();
    const after=scopeMarkers({...before,...patch});
    expect(after[0]).toEqual(scopeMarkers(before)[0]);
    expect(after[1].tOffsetUs).toBe(6000);
    expect(after[1].pulseUs).toBe(18000);
  });
  it('synced triangle moves both windows with matching per-sweep timing', () => {
    const before=profile({scan_mode:'triangle'});
    const patch=scopeDragPatch(before,1,'start',-4000);
    expect(patch.tri_window_fall).toEqual(patch.tri_window_rise);
    expect(patch.tri_exposure_delay_us?.[0]).toEqual(patch.tri_exposure_delay_us?.[1]);
    const after=scopeMarkers({...before,...patch});
    expect((after[1].tOffsetUs-after[0].tOffsetUs+40000)%40000).toBe(20000);
  });
  it('Timed return end is read-only and start preserves the applied common duration', () => {
    const before=profile({scan_mode:'triangle',tri_window_sync:false,tri_window_rise:[.1,.4],tri_window_fall:[.2,.8]});
    expect(scopeDragPatch(before,1,'end',1000,true)).toEqual({});
    const after={...before,...scopeDragPatch(before,1,'start',5000,true)};
    expect(scopeMarkers(after,true).map(m=>m.pulseUs)).toEqual([6000,6000]);
  });
  it('edits an asymmetric return against its own duration and actual origin', () => {
    const before=profile({scan_mode:'triangle',tri_rise_share:.25,tri_window_sync:false,tri_window_rise:[.1,.6],tri_window_fall:[.2,.6]});
    const patch=scopeDragPatch(before,1,'end',3000);
    expect(patch.tri_window_fall).toEqual([0,.5]);
    expect(patch.tri_exposure_delay_us).toEqual([0,6000]);
    const after=scopeMarkers({...before,...patch});
    expect(after[0]).toEqual(scopeMarkers(before)[0]);
    expect(after[1]).toMatchObject({tOffsetUs:16000,pulseUs:15000,sweep:'fall'});
  });
  it('keeps falling-only marker zero identified and editable as Return in Timed mode', () => {
    const before=profile({scan_mode:'triangle',tri_rise_share:.25,tri_trigger_rise:false,tri_window_sync:false,tri_window_fall:[.2,.6],tri_exposure_delay_us:[111,222]});
    expect(scopeMarkerName(scopeMarkers(before, true)[0]!)).toBe('Return');
    expect(scopeMarkers(before,true)).toHaveLength(1);
    const patch=scopeDragPatch(before,0,'end',3000,true);
    expect(patch.tri_window_rise).toBeUndefined();
    expect(patch.tri_window_fall).toEqual([0,.5]);
    expect(patch.tri_exposure_delay_us).toEqual([111,6222]);
    expect(scopeMarkers({...before,...patch},true)[0]).toMatchObject({sweep:'fall',pulseUs:15000});
    expect(scopeDragPatch(before,1,'body',5000)).toEqual({});
  });
  it.each([0,1])('zero-duration endpoint %s exposes only the surviving sweep', share => {
    const before=profile({scan_mode:'triangle',tri_rise_share:share,tri_window_sync:false,tri_trigger_rise:share>0,tri_trigger_fall:share<1});
    const beforeMarkers=scopeMarkers(before);
    expect(beforeMarkers).toHaveLength(1);
    expect(scopeMarkerName(beforeMarkers[0]!)).toBe(share===0?'Return':'Forward');
    const patch=scopeDragPatch(before,0,'end',1000);
    const key=share===0?'tri_window_fall':'tri_window_rise';
    expect(patch[key]?.[1]).toBeCloseTo(.925);
    expect(scopeMarkers({...before,...patch})[0].pulseUs).toBe(beforeMarkers[0].pulseUs+1000);
  });
  it('synced fractional windows follow unequal leg lengths and keep common offsets', () => {
    const before=profile({scan_mode:'triangle',tri_rise_share:.25,tri_window_sync:true,tri_window_rise:[.1,.6]});
    const patch=scopeDragPatch(before,1,'end',3000);
    expect(patch.tri_window_rise).toEqual([.1,.7]);
    expect(patch.tri_window_fall).toEqual([.1,.7]);
    expect(patch.tri_exposure_delay_us).toBeUndefined();
    expect(scopeMarkers({...before,...patch}).map(m=>m.pulseUs)).toEqual([6000,18000]);
  });
  it('Timed secondary duration is fixed even for synced unequal legs', () => {
    const before=profile({scan_mode:'triangle',tri_rise_share:.25,tri_window_sync:true,tri_window_rise:[.1,.6]});
    expect(scopeDragPatch(before,1,'end',3000,true)).toEqual({});
    const patch=scopeDragPatch(before,1,'body',1000,true);
    expect(patch.tri_window_rise).toBeUndefined();
    expect(scopeMarkers({...before,...patch},true).map(m=>m.pulseUs)).toEqual([5000,5000]);
  });
  it.each([0,1])('synced asymmetric body drag of marker %s shifts both by exactly the requested time', index => {
    const before=profile({scan_mode:'triangle',tri_rise_share:.25,tri_window_sync:true,tri_window_rise:[.05,.95],tri_window_fall:[.05,.95],tri_exposure_delay_us:[200,200]});
    const patch=scopeDragPatch(before,index,'body',1000);
    expect(patch).toEqual({tri_exposure_delay_us:[1200,1200]});
    const old=scopeMarkers(before), next=scopeMarkers({...before,...patch});
    expect(next.map((m,i)=>(m.tOffsetUs-old[i].tOffsetUs+40000)%40000)).toEqual([1000,1000]);
    expect(next.map(m=>m.pulseUs)).toEqual(old.map(m=>m.pulseUs));
  });
  it.each([0,1])('synced asymmetric end drag of marker %s preserves both start positions', index => {
    const before=profile({scan_mode:'triangle',tri_rise_share:.25,tri_window_sync:true,tri_window_rise:[.05,.65]});
    const patch=scopeDragPatch(before,index,'end',1000);
    const old=scopeMarkers(before), next=scopeMarkers({...before,...patch});
    expect(next.map(m=>m.tOffsetUs)).toEqual(old.map(m=>m.tOffsetUs));
    expect(next[index].pulseUs).toBe(old[index].pulseUs+1000);
  });
  it('uses exact-reset saw timing and duration when firmware exposes terminal endpoints', () => {
    const before=profile({scan_mode:'sawtooth',scan_hz:500,saw_window:[.05,.95]});
    expect(scopeMarkers(before,false,0)[0]).toEqual({tOffsetUs:100,pulseUs:1800});
    const patch=scopeDragPatch(before,0,'end',40,false,0);
    expect(patch.saw_window?.[1]).toBeCloseTo(.92);
  });
  it('clips duration at the existing exposure limits, and rejects invalid movement', () => {
    const before=profile();
    expect(scopeDragPatch(before,0,'end',1e8).scan_window).toEqual([0,.95]);
    expect(scopeDragPatch(before,0,'start',NaN)).toEqual({});
    expect(scopeDragPatch(before,0,'end',-1e8).scan_window).toEqual([0,.005]);
  });
  it.each([
    { appliedHz:50, requestedHz:100, expected:[-9000,1000,11000,21000] },
    { appliedHz:100, requestedHz:50, expected:[2000] },
  ])('repeats pending $appliedHz→$requestedHz Hz windows at requested frequency on the applied time axis', ({appliedHz,requestedHz,expected}) => {
    const applied=profile({scan_hz:appliedHz,scan_window:[.1,.6]});
    const requested=profile({...applied,scan_hz:requestedHz});
    const appliedPeriod=scanDefinition(applied).periodUs, requestedPeriod=scanDefinition(requested).periodUs;
    const markers=scopeMarkers(requested);
    const shown=repeatScopeWindows(markers,requestedPeriod,[-.5*appliedPeriod,1.5*appliedPeriod]);
    expect(shown.map(m=>m.start)).toEqual(expected);
    expect(shown.every(m=>m.end >= -.5*appliedPeriod && m.start <= 1.5*appliedPeriod)).toBe(true);
    expect(scopeTimingDiffers(requestedPeriod,markers,appliedPeriod,scopeMarkers(applied))).toBe(true);
  });
  it('detects pending period changes even when marker offsets and widths match', () => {
    const markers=[{tOffsetUs:1000,pulseUs:1000}];
    expect(scopeTimingDiffers(10000,markers,20000,markers)).toBe(true);
    expect(scopeTimingDiffers(10000,markers,10000,markers)).toBe(false);
  });
  it('derives all visible repetitions for large period ratios rather than a fixed cycle list', () => {
    const shown=repeatScopeWindows([{tOffsetUs:100,pulseUs:200}],1000,[-100000,300000]);
    expect(shown).toHaveLength(400);
    expect(shown[0].cycle).toBe(-100);
    expect(shown.at(-1)?.cycle).toBe(299);
  });
  it('shows exposures that cross the cycle boundary and repeats both triangle pulses', () => {
    const shown=repeatScopeWindows([{tOffsetUs:18000,pulseUs:5000}],20000);
    expect(shown).toContainEqual({index:0,start:-2000,end:3000,cycle:-1});
    expect(shown).toContainEqual({index:0,start:18000,end:23000,cycle:0});
  });
});
describe('compass direction', () => {
  it('snaps to whole degrees by default and preserves fractional angles with the modifier', () => {
    const angle=23.4*Math.PI/180;
    expect(compassAngle(Math.cos(angle),Math.sin(angle),'ellipse')).toBe(23);
    expect(compassAngle(Math.cos(angle)*10000,Math.sin(angle)*10000,'ellipse',true)).toBeCloseTo(23.4);
  });
  it('keyboard arrows return fractional angles to whole degrees, modifiers retain fine adjustment', () => {
    expect(compassStep(23.4,1)).toBe(24);
    expect(compassStep(23.6,1)).toBe(24);
    expect(compassStep(23.4,-1)).toBe(23);
    expect(compassStep(-46.9,1)).toBe(-46);
    expect(compassStep(23.4,1,true)).toBeCloseTo(23.5);
    expect(compassStep(180,1)).toBe(-179);
  });
  it('round trips displayed arrow direction for legacy inverted profiles', () => {
    for (const mode of ['ellipse','triangle','sawtooth'] as const) {
      const display=compassDisplayAngle(32.4,mode,true)*Math.PI/180;
      expect(compassAngle(Math.cos(display),Math.sin(display),mode,true,true)).toBeCloseTo(32.4);
    }
  });
  it('retains sawtooth down-zero and other pattern right-zero semantics', () => {
    expect(compassAngle(0,1,'sawtooth')).toBe(0);
    expect(compassAngle(1,0,'triangle')).toBe(0);
    expect(compassDisplayAngle(0,'sawtooth',false)).toBe(90);
    expect(compassDisplayAngle(0,'ellipse',true)).toBe(180);
  });
});
