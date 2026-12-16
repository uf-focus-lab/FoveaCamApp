// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
import type { ScanProfile } from './contract';
import type { TrajectorySpec, TrajectoryFrameOutcome } from '@orchestrator/controller';
import { flipToleranceUs, markerFlipped, scheduleStartNs, sweepUs, normalizeScanProfile, timedWindowMarkers, windowMarkers, type WindowMarker } from './scan';
import type { Pos } from '@lib/controller-codec';
import type { FrozenDecoderScan } from '@lib/decoder-inspection';
import { compilePeriodic, type PeriodicCompilation } from './periodic';
import { delayedProfileMarkers, profileWindowMarkers, scanDefinition } from './scan-definition';
export type ScanSide = 'L' | 'R';
export type EyeScanBuild = {
    profile: ScanProfile;
    spec: TrajectorySpec;
    raw: ReturnType<typeof windowMarkers>;
    flips: boolean[];
    overrun: boolean;
    compilation: PeriodicCompilation['metadata'] & { backend: 'uniform-lut' | 'timestamped-lut' };
    /** Settled demanded-location pose, independent of authored DC and scan inversion. */
    neutral: Pos;
};
export type EyeScanWaveform = {
    periodUs: number;
    samples: TrajectorySpec['samples'];
    uniform: boolean;
    compilation: EyeScanBuild['compilation'];
    neutral: Pos;
};
export type EyeScanCompileOptions = { uniform?: boolean; voltageLimit?: number; terminalEndpoint?: boolean };
export type ScanVoltageMap = (offset: Pos) => { left: Pos; right: Pos };
/** Timing edits do not alter the expensive calibrated voltage waveform. */
export function eyeScanWaveformKey(p: ScanProfile): unknown[] {
    return p.scan_fourier ? ['fourier', p.scan_fourier, p.scan_invert]
        : [p.scan_mode, p.scan_hz, p.scan_axis_deg, p.scan_amp, p.scan_ratio, p.scan_invert, p.tri_rise_share];
}
export function compileEyeScanWaveform(side: ScanSide, p: ScanProfile, volts: ScanVoltageMap,
    options: EyeScanCompileOptions = {}): EyeScanWaveform {
    const resetDurationUs = !p.scan_fourier && p.scan_mode === 'sawtooth' ? options.terminalEndpoint ? 0 : 1 : undefined;
    const d = scanDefinition(p, resetDurationUs), { periodUs } = d;
    const discontinuousTriangle = d.triangleDurations?.some(t => t === 0) ?? false;
    if (discontinuousTriangle && !options.terminalEndpoint)
        throw new Error('A zero-duration triangle sweep requires controller firmware 2.5 or newer');
    const sign = p.scan_invert ? -1 : 1;
    const turnOnUniformGrid = !d.triangleDurations || !discontinuousTriangle && Array.from({ length: d.minSamples }, (_, k) => Math.round(k * periodUs / d.minSamples)).includes(d.triangleDurations[0]);
    const uniform = !!options.uniform && d.authoring !== 'sawtooth-exact' && turnOnUniformGrid;
    const hasTerminalEndpoint = discontinuousTriangle || resetDurationUs === 0;
    const first = hasTerminalEndpoint ? d.offsetAt(0) : null;
    const terminalOffset = first ? { x: -sign * first.x, y: -sign * first.y } : undefined;
    const knotsUs = d.authoring === 'sawtooth-exact' && !hasTerminalEndpoint ? [periodUs - 1]
        : d.triangleDurations && !uniform && !hasTerminalEndpoint ? [d.triangleDurations[0]] : [];
    const compiled = compilePeriodic({
        periodUs, authoring: d.authoring, minSamples: d.minSamples,
        maxSamples: uniform ? 2048 : 1024, eye: side,
        offsetAt: phase => { const o = d.offsetAt(phase); return { x: sign * o.x, y: sign * o.y }; },
        voltsAt: volts, voltageLimit: options.voltageLimit,
        rangePolicy: p.scan_fourier ? 'reject' : 'clamp',
        knotsUs, terminalOffset,
    });
    const zero = volts({ x: 0, y: 0 })[side === 'L' ? 'left' : 'right'];
    if (!Number.isFinite(zero.x) || !Number.isFinite(zero.y)) throw new Error('Periodic neutral pose has a non-finite voltage');
    const limit = options.voltageLimit ?? Infinity;
    const neutral = { x: Math.max(-limit, Math.min(limit, zero.x)), y: Math.max(-limit, Math.min(limit, zero.y)) };
    return { periodUs, samples: compiled.samples, uniform, neutral,
        compilation: { ...compiled.metadata, ...(resetDurationUs !== undefined || discontinuousTriangle ? { resetDurationUs: resetDurationUs ?? 0 } : {}), backend: uniform ? 'uniform-lut' : 'timestamped-lut' } };
}
/** Cheap timing assembly retains the calibrated sample array by reference. */
export function assembleEyeScan(side: ScanSide, profile: ScanProfile, waveform: EyeScanWaveform,
    timedPulse: number | null = null): EyeScanBuild {
    const p = normalizeScanProfile(profile, profile), d = scanDefinition(p), { periodUs } = waveform;
    const raw = profileWindowMarkers(p, waveform.compilation.resetDurationUs);
    const timed = timedPulse === null ? { markers: raw, overrun: false } : timedWindowMarkers(p.scan_mode === "sawtooth" && waveform.compilation.resetDurationUs === 0 ? "ellipse" : d.mode, d.hz, raw, timedPulse, p.tri_rise_share);
    const spec: TrajectorySpec = {
        periodUs, samples: waveform.samples,
        ...(waveform.uniform ? { uniform: true } : {}),
        markers: delayedProfileMarkers(p, timed.markers).map(m => ({ tOffsetUs: m.tOffsetUs, pulseUs: m.pulseUs, cameras: [side] })),
        step: false, ...(side === 'L' ? { leftOnly: true } : { rightOnly: true }),
    };
    return { profile: p, spec, raw, overrun: timed.overrun, compilation: waveform.compilation,
        neutral: waveform.neutral,
        flips: timed.markers.map(m => p.scan_fourier ? false : markerFlipped(p.scan_mode, periodUs, m, p.scan_invert)) };
}
/** Each eye owns its period and epoch. Exposure compensation does not change marker identity. */
export function buildEyeScan(side: ScanSide, profile: ScanProfile, volts: ScanVoltageMap,
    timedPulse: number | null = null, options: EyeScanCompileOptions = {}): EyeScanBuild {
    return assembleEyeScan(side, profile, compileEyeScanWaveform(side, profile, volts, options), timedPulse);
}

export type ScanScope = {
    calibrated: boolean;
    error: string | null;
    periodUs: number;
    neutral: Pos;
    points: Array<{ tOffsetUs: number; x: number; y: number }>;
    markers: WindowMarker[];
    compilation: EyeScanBuild['compilation'] | null;
};
/** Plot every executable knot; nonlinear calibration can add high harmonics. */
export function eyeScanScope(b: EyeScanBuild): ScanScope {
    const { spec, neutral } = b, P = spec.periodUs;
    const times = new Set(spec.samples.map(s => s.tOffsetUs));
    const markers = (spec.markers ?? []).map((m, i) => ({ tOffsetUs: m.tOffsetUs, pulseUs: m.pulseUs, ...(b.raw[i]?.sweep ? { sweep: b.raw[i]!.sweep } : {}) }));
    for (const m of markers) { times.add(m.tOffsetUs % P); times.add((m.tOffsetUs + m.pulseUs) % P); }
    if (b.compilation.authoring === 'sawtooth-exact' && b.compilation.resetDurationUs !== 0) times.add(P - 1);
    const samples = spec.samples, key = spec.leftOnly ? 'left' : 'right';
    let i = 0;
    const points = [...times].sort((a, b) => a - b).map(tOffsetUs => {
        while (i + 1 < samples.length && samples[i + 1]!.tOffsetUs <= tOffsetUs) i++;
        const a = samples[i]!, next = samples[(i + 1) % samples.length]!;
        const end = i + 1 === samples.length ? P : next.tOffsetUs;
        const f = end === a.tOffsetUs ? 0 : (tOffsetUs - a.tOffsetUs) / (end - a.tOffsetUs);
        return { tOffsetUs,
            x: a[key].x + f * (next[key].x - a[key].x) - neutral.x,
            y: a[key].y + f * (next[key].y - a[key].y) - neutral.y,
        };
    });
    return { calibrated: true, error: null, periodUs: P, neutral, points, markers, compilation: b.compilation };
}

export function freezeEyeScan(side: ScanSide, built: EyeScanBuild, exposure: FrozenDecoderScan['exposure'],
    provenance: FrozenDecoderScan['provenance']): FrozenDecoderScan {
    const key = side === 'L' ? 'left' : 'right';
    return structuredClone({
        state: built.profile,
        scope: eyeScanScope(built),
        timed: exposure?.exposure_mode === 'Timed',
        exposure,
        voltage_samples: built.spec.samples.map(sample => ({ t_offset_us: sample.tOffsetUs, ...sample[key] })),
        provenance,
    });
}
export function eyeFlipTolerance(b: EyeScanBuild) {
    const markers = b.spec.markers ?? [];
    return flipToleranceUs(b.spec.periodUs, b.profile.scan_fourier ? b.spec.periodUs : Math.min(...(scanDefinition(b.profile).triangleDurations?.filter(t => t > 0) ?? [sweepUs(b.profile.scan_hz)])), markers.map((m, i) => ({ startUs: m.tOffsetUs, endUs: m.tOffsetUs + m.pulseUs, flip: b.flips[i] ?? false })));
}
export type EyeTrajectory = {
    readonly id?: number | null;
    state: string;
    start(at: bigint): Promise<void>;
    stop(holdInputsUntilClose?: boolean): Promise<void>;
    close(): Promise<void>;
    onFrame(fn: (f: TrajectoryFrameOutcome) => void): () => void;
    onStateChange(fn: (state: string) => void): () => void;
};
export type IndependentScanHooks = {
    open(side: ScanSide, built: EyeScanBuild): Promise<EyeTrajectory>;
    build(side: ScanSide): EyeScanBuild;
    arm(side: ScanSide, pulse: number): Promise<void>;
    restore(): Promise<void>;
    drain?(side: ScanSide, built: EyeScanBuild): Promise<void>;
    beforeStart(builds: Record<ScanSide, EyeScanBuild>, changed: readonly ScanSide[]): void | Promise<void>;
    changed(builds: Record<ScanSide, EyeScanBuild>): void;
    frame(side: ScanSide, built: EyeScanBuild, frame: TrajectoryFrameOutcome): void;
    ended(side: ScanSide, state: string): void;
    now(): bigint;
};
/** Serialized by the session's existing operation queue. Cleanup always restores both cameras. */
export class IndependentScanRun {
    readonly lanes: Partial<Record<ScanSide, {
        trajectory: EyeTrajectory;
        built: EyeScanBuild;
        startedAt: bigint;
        unsubs: Array<() => void>;
    }>> = {};
    active = false;
    private stopping = false;
    private reference: bigint | null = null;
    constructor(private hooks: IndependentScanHooks) { }
    private clockOffset: bigint | null = null;
    rebaseClock(offset: bigint): void {
        if (this.clockOffset !== null) {
            const delta = offset - this.clockOffset;
            if (this.reference !== null)
                this.reference += delta;
            for (const lane of Object.values(this.lanes))
                lane.startedAt += delta;
        }
        this.clockOffset = offset;
    }
    async start(cancelled: () => boolean): Promise<void> {
        this.stopping = false;
        try {
            let builds: Record<ScanSide, EyeScanBuild>;
            const armed: Partial<Record<ScanSide, number>> = {};
            do {
                for (const side of ['L', 'R'] as const) {
                    const built = await this.armLatest(side, cancelled);
                    armed[side] = built.raw[0]?.pulseUs ?? 1;
                }
                builds = { L: this.hooks.build('L'), R: this.hooks.build('R') };
            } while ((builds.L.raw[0]?.pulseUs ?? 1) !== armed.L || (builds.R.raw[0]?.pulseUs ?? 1) !== armed.R);
            await this.hooks.beforeStart(builds, ["L", "R"]);
            for (const side of ['L', 'R'] as const) {
                const built = builds[side];
                const trajectory = await this.hooks.open(side, built);
                this.lanes[side] = {
                    trajectory, built, startedAt: 0n, unsubs: [
                        trajectory.onFrame(f => this.hooks.frame(side, built, f)),
                        trajectory.onStateChange(state => { if (this.active && !this.stopping && state !== 'running')
                            this.hooks.ended(side, state); }),
                    ]
                };
            }
            const earliest = this.hooks.now() + 50000000n;
            this.reference ??= earliest;
            for (const side of ['L', 'R'] as const) {
                if (cancelled())
                    throw new Error('scan cancelled');
                const lane = this.lanes[side]!;
                lane.startedAt = scheduleStartNs(this.reference, earliest, lane.built.spec.periodUs, lane.built.profile.scan_phase);
                await lane.trajectory.start(lane.startedAt);
            }
            if (cancelled() || Object.values(this.lanes).some(l => l.trajectory.state !== 'running'))
                throw new Error('scan ended before start completed');
            this.active = true;
            this.hooks.changed(builds);
        }
        catch (e) {
            await this.stop(false);
            throw e;
        }
    }
    /** Restart only changed lanes, preserving the other eye's clock and camera timing. */
    async update(cancelled: () => boolean): Promise<void> {
        if (!this.active)
            return;
        try {
            if (Object.values(this.lanes).some(l => l.trajectory.state !== "running"))
                throw new Error("controller ended the trajectory run");
            for (const side of ['L', 'R'] as const) {
                const lane = this.lanes[side]!;
                const requested = this.hooks.build(side);
                if (JSON.stringify(requested.spec) === JSON.stringify(lane.built.spec) && JSON.stringify(requested.profile) === JSON.stringify(lane.built.profile))
                    continue;
                lane.unsubs[1]?.();
                await lane.trajectory.stop(true);
                await this.hooks.drain?.(side, lane.built);
                lane.unsubs[0]?.();
                await lane.trajectory.close();
                delete this.lanes[side];
                if (cancelled())
                    throw new Error('scan cancelled');
                const built = await this.armLatest(side, cancelled);
                const trajectory = await this.hooks.open(side, built);
                this.lanes[side] = {
                    trajectory, built, startedAt: 0n, unsubs: [
                        trajectory.onFrame(f => this.hooks.frame(side, built, f)),
                        trajectory.onStateChange(state => { if (this.active && !this.stopping && state !== 'running')
                            this.hooks.ended(side, state); }),
                    ]
                };
                const builds = { L: this.lanes.L!.built, R: this.lanes.R!.built };
                await this.hooks.beforeStart(builds, [side]);
                if (cancelled())
                    throw new Error('scan cancelled');
                const earliest = this.hooks.now() + 50000000n;
                this.lanes[side]!.startedAt = scheduleStartNs(this.reference ?? earliest, earliest, built.spec.periodUs, built.profile.scan_phase);
                await trajectory.start(this.lanes[side]!.startedAt);
                if (trajectory.state !== 'running')
                    throw new Error('scan ended before restart completed');
                this.hooks.changed(builds);
            }
        }
        catch (e) {
            await this.stop();
            throw e;
        }
    }
    private async armLatest(side: ScanSide, cancelled: () => boolean): Promise<EyeScanBuild> {
        for (;;) {
            if (cancelled())
                throw new Error('scan cancelled');
            const requested = this.hooks.build(side), pulse = requested.raw[0]?.pulseUs ?? 1;
            await this.hooks.arm(side, pulse);
            const latest = this.hooks.build(side);
            if ((latest.raw[0]?.pulseUs ?? 1) === pulse)
                return latest;
        }
    }
    async stop(resetReference = true): Promise<void> {
        this.stopping = true;
        this.active = false;
        const failures: unknown[] = [];
        const lanes = (['L', 'R'] as const).flatMap(side => {
            const lane = this.lanes[side];
            return lane ? [{ side, lane }] : [];
        });
        // STOP both clocks before waiting for either camera's final exposure.
        // State notices are muted, but frame listeners and DAC ownership remain
        // live until every exposure has drained against its originating spec.
        for (const { lane } of lanes) lane.unsubs[1]?.();
        const stops = await Promise.allSettled(lanes.map(({ lane }) =>
            Promise.resolve().then(() => lane.trajectory.stop(true))));
        for (const result of stops)
            if (result.status === 'rejected') failures.push(result.reason);
        const drains = await Promise.allSettled(lanes.map(({ side, lane }) =>
            Promise.resolve().then(() => this.hooks.drain?.(side, lane.built))));
        for (const result of drains)
            if (result.status === 'rejected') failures.push(result.reason);
        for (const { side, lane } of lanes) {
            delete this.lanes[side];
            lane.unsubs[0]?.();
        }
        const closes = await Promise.allSettled(lanes.map(({ lane }) =>
            Promise.resolve().then(() => lane.trajectory.close())));
        for (const result of closes)
            if (result.status === 'rejected') failures.push(result.reason);
        try {
            await this.hooks.restore();
        }
        catch (e) {
            failures.push(e);
        }
        if (resetReference)
            this.reference = null;
        if (failures.length)
            throw failures[0];
    }
}
