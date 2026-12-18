// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
import type { ScanCompilation, ScanProfile } from './contract';
import type { TrajectorySpec, TrajectoryFrameOutcome } from '@orchestrator/controller';
import { flipToleranceUs, markerFlipped, scheduleStartNs, sweepUs, normalizeScanProfile, windowMarkers, ZIGZAG_MAX_BATCHES, type WindowMarker } from './scan';
import type { Pos } from '@lib/controller-codec';
import type { FrozenDecoderScan } from '@lib/decoder-inspection';
import { compilePeriodic } from './periodic';
import { compileSnakeCubic, cubicVoltageAt, snakeVoltageSegments, type CubicVoltageSegment } from './snake-cubic';
import { delayedProfileMarkers, profilePhaseRad, profileWindowMarkers, scanDefinition, timedProfileWindowMarkers } from './scan-definition';
// The two eye lanes share the 4096-record controller pool.
const MAX_SAMPLES_PER_EYE = 2048;
export type ScanSide = 'L' | 'R';
export type EyeScanBuild = {
    profile: ScanProfile;
    spec: TrajectorySpec;
    raw: ReturnType<typeof windowMarkers>;
    flips: boolean[];
    overrun: boolean;
    compilation: ScanCompilation;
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
export type EyeScanCompileOptions = { uniform?: boolean; voltageLimit?: number; biasVolts?: number; maxSlewVoltsPerMs?: number; transferRampUs?: number; terminalEndpoint?: boolean };
export type ScanVoltageMap = (offset: Pos) => { left: Pos; right: Pos };
/** Timing edits do not alter the expensive calibrated voltage waveform. */
export function eyeScanWaveformKey(p: ScanProfile): unknown[] {
    return p.scan_fourier ? ['fourier', p.scan_fourier, p.scan_invert]
        : p.scan_mode === 'zigzag' ? ['zigzag', p.zigzag_row_duration_us, p.zigzag_row_blank_us, p.zigzag_flyback_blank_us,
            p.zigzag_rows, p.zigzag_amp_x, p.zigzag_amp_y, p.scan_invert]
        : [p.scan_mode, p.scan_hz, p.scan_axis_deg, p.scan_amp, p.scan_ratio, p.scan_invert, p.tri_rise_share];
}
export function compileEyeScanWaveform(side: ScanSide, p: ScanProfile, volts: ScanVoltageMap,
    options: EyeScanCompileOptions = {}): EyeScanWaveform {
    const resetDurationUs = !p.scan_fourier && p.scan_mode === 'sawtooth' ? options.terminalEndpoint ? 0 : 1 : undefined;
    const d = scanDefinition(p, resetDurationUs, options.transferRampUs), { periodUs } = d;
    const discontinuousTriangle = d.triangleDurations?.some(t => t === 0) ?? false;
    if (discontinuousTriangle && !options.terminalEndpoint)
        throw new Error('A zero-duration triangle sweep requires controller firmware 2.5 or newer');
    const sign = p.scan_invert ? -1 : 1;
    const key = side === 'L' ? 'left' : 'right';
    const inverted = (o: Pos) => ({ x: sign * o.x, y: sign * o.y });
    const zero = volts({ x: 0, y: 0 })[key];
    if (!Number.isFinite(zero.x) || !Number.isFinite(zero.y)) throw new Error('Periodic neutral pose has a non-finite voltage');
    const neutralAt = (limit: number) => ({
        x: Math.max(-limit, Math.min(limit, zero.x)), y: Math.max(-limit, Math.min(limit, zero.y)),
    });
    if (d.zigzag) {
        const dacBiasVolts = options.biasVolts ?? 90;
        const { samples, metadata, peakSlewVoltsPerMs } = compileSnakeCubic(
            d.zigzag, o => volts(inverted(o))[key], { ...options, biasVolts: dacBiasVolts, maxSamples: MAX_SAMPLES_PER_EYE });
        return { periodUs, samples, uniform: false, neutral: neutralAt(metadata.voltageLimit),
            compilation: { ...metadata, backend: 'cubic-bezier', dacBiasVolts, peakSlewVoltsPerMs } };
    }
    const turnOnUniformGrid = !d.triangleDurations || !discontinuousTriangle && Array.from({ length: d.minSamples }, (_, k) => Math.round(k * periodUs / d.minSamples)).includes(d.triangleDurations[0]);
    const uniform = !!options.uniform && d.authoring !== 'sawtooth-exact' && turnOnUniformGrid;
    const hasTerminalEndpoint = discontinuousTriangle || resetDurationUs === 0;
    const first = hasTerminalEndpoint ? d.offsetAt(0) : null;
    const terminalOffset = first ? { x: -sign * first.x, y: -sign * first.y } : undefined;
    const knotsUs = d.authoring === 'sawtooth-exact' && !hasTerminalEndpoint ? [periodUs - 1]
        : d.triangleDurations && !uniform && !hasTerminalEndpoint ? [d.triangleDurations[0]] : [];
    const compiled = compilePeriodic({
        periodUs, authoring: d.authoring, minSamples: d.minSamples,
        maxSamples: uniform ? MAX_SAMPLES_PER_EYE : 1024, eye: side,
        offsetAt: phase => inverted(d.offsetAt(phase)), voltsAt: volts, voltageLimit: options.voltageLimit,
        rangePolicy: p.scan_fourier ? 'reject' : 'clamp', knotsUs, terminalOffset,
    });
    const neutral = neutralAt(options.voltageLimit ?? Infinity);
    return { periodUs, samples: compiled.samples, uniform, neutral,
        compilation: { ...compiled.metadata, ...(resetDurationUs !== undefined || discontinuousTriangle ? { resetDurationUs: resetDurationUs ?? 0 } : {}), backend: uniform ? 'uniform-lut' : 'timestamped-lut' } };
}
/** Cheap timing assembly retains the calibrated sample array by reference. */
export function assembleEyeScan(side: ScanSide, profile: ScanProfile, waveform: EyeScanWaveform,
    timedPulse: number | null = null): EyeScanBuild {
    const p = normalizeScanProfile(profile, profile), { periodUs } = waveform;
    const raw = profileWindowMarkers(p, waveform.compilation.resetDurationUs);
    if (!p.scan_fourier && p.scan_mode === 'zigzag' && raw.length > ZIGZAG_MAX_BATCHES)
        throw new Error(`Snake needs ${raw.length} trigger markers, but the controller allows ${ZIGZAG_MAX_BATCHES}. Increase the rows per exposure.`);
    const timed = timedPulse === null ? { markers: raw, overrun: false } : timedProfileWindowMarkers(p, raw, timedPulse, waveform.compilation.resetDurationUs);
    const spec: TrajectorySpec = {
        periodUs, samples: waveform.samples,
        ...(waveform.uniform ? { uniform: true } : {}),
        ...(waveform.compilation.backend === 'cubic-bezier' ? { cubic: true } : {}),
        markers: delayedProfileMarkers(p, timed.markers, timedPulse === null).map(m => ({ tOffsetUs: m.tOffsetUs, pulseUs: m.pulseUs, cameras: [side] })),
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
function cubicSegments(b: EyeScanBuild): CubicVoltageSegment[] {
    const c = b.compilation;
    return c.backend === 'cubic-bezier' ? snakeVoltageSegments(b.spec.samples, c.dacBiasVolts, c.voltageLimit) : [];
}

function cubicTrace(segments: CubicVoltageSegment[], times: Set<number>) {
    for (const segment of segments) {
        for (let i = 1; i < 4; i++)
            times.add(segment.start_us + (segment.end_us - segment.start_us) * i / 4);
    }
    let index = 0;
    return [...times].sort((a, b) => a - b).map(tOffsetUs => {
        while (index + 1 < segments.length && segments[index]!.end_us <= tOffsetUs) index++;
        const { start_us, end_us, controls } = segments[index]!;
        return { tOffsetUs, ...cubicVoltageAt(controls, (tOffsetUs - start_us) / (end_us - start_us)) };
    });
}

/** Plot every executable knot and the calibrated curve between cubic knots. */
export function eyeScanScope(b: EyeScanBuild): ScanScope {
    const { spec, neutral } = b, P = spec.periodUs;
    const times = new Set(spec.samples.map(s => s.tOffsetUs));
    const markers = (spec.markers ?? []).map((m, i) => ({ tOffsetUs: m.tOffsetUs, pulseUs: m.pulseUs, ...(b.raw[i]?.sweep ? { sweep: b.raw[i]!.sweep } : {}) }));
    for (const m of markers) { times.add(m.tOffsetUs % P); times.add((m.tOffsetUs + m.pulseUs) % P); }
    if (b.compilation.backend === 'cubic-bezier') {
        const points = cubicTrace(cubicSegments(b), times).map(p => ({ tOffsetUs: p.tOffsetUs, x: p.x - neutral.x, y: p.y - neutral.y }));
        return { calibrated: true, error: null, periodUs: P, neutral, points, markers, compilation: b.compilation };
    }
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

export function eyeScanVoltageMetadata(side: ScanSide, built: EyeScanBuild): Pick<FrozenDecoderScan, 'voltage_samples' | 'cubic_voltage_segments'> {
    if (built.compilation.backend === 'cubic-bezier') {
        const segments = cubicSegments(built);
        const trace = cubicTrace(segments, new Set(built.spec.samples.map(s => s.tOffsetUs)));
        return {
            voltage_samples: trace.map(({ tOffsetUs, x, y }) => ({ t_offset_us: tOffsetUs, x, y })),
            cubic_voltage_segments: segments,
        };
    }
    const key = side === 'L' ? 'left' : 'right';
    return { voltage_samples: built.spec.samples.map(sample => ({ t_offset_us: sample.tOffsetUs, ...sample[key] })) };
}

export function freezeEyeScan(side: ScanSide, built: EyeScanBuild, exposure: FrozenDecoderScan['exposure'],
    provenance: FrozenDecoderScan['provenance']): FrozenDecoderScan {
    return structuredClone({
        state: built.profile,
        scope: eyeScanScope(built),
        timed: exposure?.exposure_mode === 'Timed',
        exposure,
        ...eyeScanVoltageMetadata(side, built),
        provenance,
    });
}
export function eyeFlipTolerance(b: EyeScanBuild) {
    const markers = b.spec.markers ?? [];
    return flipToleranceUs(b.spec.periodUs, b.profile.scan_fourier ? b.spec.periodUs : Math.min(...(scanDefinition(b.profile).triangleDurations?.filter(t => t > 0) ?? [sweepUs(b.profile.scan_hz)])), markers.map((m, i) => ({ startUs: m.tOffsetUs, endUs: m.tOffsetUs + m.pulseUs, flip: b.flips[i] ?? false })));
}
export type EyeTrajectory = {
    trim?(cycle: number, delayNs: number): Promise<void>;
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
/** Clock and listeners belong to one controller run. A cached build can
 * be started many times, each with a new cycle zero and no prior trims. */
export type EyeScanLane = {
    readonly trajectory: EyeTrajectory;
    readonly built: EyeScanBuild;
    startedAt: bigint;
    readonly trim: { cycle: number; ns: number; prior: number };
    detachFrames(): void;
    detachState(): void;
};

/** Serialized by the session's existing operation queue. Cleanup always restores both cameras. */
export class IndependentScanRun {
    readonly lanes: Partial<Record<ScanSide, EyeScanLane>> = {};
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
    private async openLane(side: ScanSide, built: EyeScanBuild): Promise<EyeScanLane> {
        const trajectory = await this.hooks.open(side, built);
        const lane: EyeScanLane = {
            trajectory, built, startedAt: 0n, trim: { cycle: -1, ns: 0, prior: 0 },
            detachFrames: () => {}, detachState: () => {},
        };
        // Register ownership before subscribing so stop() also closes a
        // partially initialized trajectory if a subscription fails.
        this.lanes[side] = lane;
        lane.detachFrames = trajectory.onFrame(f => this.hooks.frame(side, built, f));
        lane.detachState = trajectory.onStateChange(state => {
            if (this.active && !this.stopping && state !== 'running') this.hooks.ended(side, state);
        });
        return lane;
    }

    private async startLane(lane: EyeScanLane, earliest: bigint, cancelled: () => boolean) {
        if (cancelled()) throw new Error('scan cancelled');
        this.reference ??= earliest;
        lane.startedAt = scheduleStartNs(this.reference, earliest, lane.built.spec.periodUs, profilePhaseRad(lane.built.profile));
        await lane.trajectory.start(lane.startedAt);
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
            for (const side of ['L', 'R'] as const) await this.openLane(side, builds[side]);
            const earliest = this.hooks.now() + 50_000_000n;
            for (const side of ['L', 'R'] as const) await this.startLane(this.lanes[side]!, earliest, cancelled);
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
                if (requested === lane.built || (JSON.stringify(requested.profile) === JSON.stringify(lane.built.profile)
                    && JSON.stringify(requested.spec) === JSON.stringify(lane.built.spec)))
                    continue;
                lane.detachState();
                await lane.trajectory.stop(true);
                await this.hooks.drain?.(side, lane.built);
                lane.detachFrames();
                await lane.trajectory.close();
                delete this.lanes[side];
                if (cancelled())
                    throw new Error('scan cancelled');
                const built = await this.armLatest(side, cancelled);
                const next = await this.openLane(side, built);
                const builds = { L: this.lanes.L!.built, R: this.lanes.R!.built };
                await this.hooks.beforeStart(builds, [side]);
                await this.startLane(next, this.hooks.now() + 50_000_000n, cancelled);
                if (next.trajectory.state !== 'running')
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
        for (const { lane } of lanes) lane.detachState();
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
            lane.detachFrames();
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
