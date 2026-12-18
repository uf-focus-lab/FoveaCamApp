// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { Protocol } from 'core/Controller';
import type { EyeScanBuild, EyeScanLane } from './independent-scan';
import { GAP_TOLERANCE_US } from './optical-detector';
import { rasterTiming } from './raster-timing';

const clamp = (v: number, n: number) => Math.max(-n, Math.min(n, v));

// Firmware stretches a 16 ms return with 1 ms guards. Its smoothstep
// time warp has peak slope 1.5. Reserve headroom even for a full trim.
const { TRIM_MAX_NS: MAX_TRIM_NS, TRIM_SPAN_US: RETURN_US, TRIM_CLEAR_US: CLEAR_US } = Protocol.Limits;
const SPEED_FACTOR = 1 + Math.ceil(1.5 * MAX_TRIM_NS / RETURN_US) / 1000;

export function phaseSamplingPlan(built: EyeScanBuild, maxSlewVoltsPerMs: number) {
    const { profile: p, compilation, spec } = built;
    const { batchRows, batches, rows, intervalUs, wrapUs } = rasterTiming(p);
    if (p.scan_fourier || p.scan_mode !== 'zigzag' || !spec.cubic ||
        compilation.backend !== 'cubic-bezier' || compilation.peakSlewVoltsPerMs * SPEED_FACTOR > maxSlewVoltsPerMs ||
        batches < 4 || rows < 12 || spec.markers?.length !== batches ||
        Math.abs(wrapUs - intervalUs) < 2 * GAP_TOLERANCE_US || p.zigzag_row_duration_us < 1000 ||
        spec.periodUs < Protocol.Limits.TRIM_MIN_PERIOD_US || p.zigzag_flyback_blank_us < CLEAR_US ||
        spec.markers.some(m => m.tOffsetUs + m.pulseUs > spec.periodUs - CLEAR_US)) return null;

    // Small batches cannot resolve the comb on a single frame. Read the
    // fresh central region of the rolling stack and leave delivery time.
    const stacked = batchRows < 12 || batches > 8;
    const sampleIndex = stacked ? Math.min(batches - 2, Math.floor(batches * .8)) : batches - 2;
    const lastIndex = Math.min(batches - 2, sampleIndex + Math.ceil(40_000 / intervalUs));
    return {
        params: { kind: 'snake-phase', rows: stacked ? rows : batchRows, batches, intervalUs, wrapUs, stacked, sampleIndex },
        accepts(marker: number | null) {
            return marker !== null && marker >= sampleIndex && marker <= lastIndex;
        },
    };
}

/** Acknowledgement schedules the correction for the next cycle. */
export function trimAtCycle({ trim }: EyeScanLane, cycle: number) {
    return cycle > trim.cycle ? trim.ns : trim.prior;
}

/** Store only acknowledged corrections. A trim takes effect at flyback,
 * so the current exposure still belongs to the preceding clock offset. */
export async function applyPhaseSample(lane: EyeScanLane, loop: OpticalLock, cycle: number, cost: number | null) {
    const { trajectory, trim } = lane;
    if (cycle <= trim.cycle || trajectory.state !== 'running' || !trajectory.trim) return false;
    const delta = loop.observe(cycle, cost);
    if (delta) await trajectory.trim(cycle, delta);
    trim.cycle = cycle;
    trim.prior = trim.ns;
    trim.ns += delta;
    return true;
}

export type PhaseState = 'Searching' | 'Tracking' | 'No signal' | 'Out of range';
/** A bounded, local extremum-seeking PLL. The image error is unsigned.
 * Compare nearby phases for the sign, first over a coarse bracket, then
 * with a small symmetric timing probe and PI tracking of clock drift. */
export class OpticalLock {
    private readonly step: number;
    private scan = new Map<number, number>();
    private pos = 0;
    private probe = 0;
    private first = 0;
    private center = 0;
    private baseline = 0;
    private bad = 0;
    private last = -1;
    state: PhaseState = 'Searching';
    offsetNs = 0;
    driftNs = 0;
    constructor(durationUs: number) {
        this.step = Math.min(60, durationUs / 85);
    }
    private move(targetUs: number) {
        const delta = Math.round(clamp(targetUs * 1000 - this.offsetNs, MAX_TRIM_NS));
        this.offsetNs += delta;
        return delta;
    }
    private restart() {
        this.scan.clear();
        this.pos = this.probe = this.bad = this.driftNs = 0;
        this.center = this.offsetNs / 1000;
        this.state = 'Searching';
    }
    observe(cycle: number, cost: number | null) {
        if (cycle <= this.last || this.state === 'Out of range') return 0;
        if (this.last >= 0 && cycle !== this.last + 1) this.restart();
        this.last = cycle;
        if (cost === null || !Number.isFinite(cost)) {
            this.restart();
            this.state = 'No signal';
            return 0;
        }
        if (this.state !== 'Tracking') {
            this.state = 'Searching';
            this.scan.set(this.pos, cost);
            const [best, low] = [...this.scan].sort((a,b) => a[1] - b[1])[0]!;
            const l = this.scan.get(best - 1), r = this.scan.get(best + 1);
            if (l !== undefined && r !== undefined && Math.max(l,r) - low > .09) {
                this.center += (best + clamp((l-r)/(2*(l+r-2*low)), .5)) * this.step;
                this.baseline = low;
                this.state = 'Tracking';
                this.probe = -1;
            } else {
                // Expand on the improving side. Never chase a whole-row alias.
                const next = [best+1,best-1,1,-1,2,-2,3,-3,4,-4,5,-5]
                    .find(k => Math.abs(k) <= 5 && Math.abs(k-this.pos)*this.step <= MAX_TRIM_NS / 1000 && !this.scan.has(k));
                if (next === undefined) {
                    this.state = 'Out of range';
                    return this.move(this.center);
                }
                this.pos = next;
                return this.move(this.center + this.step * next);
            }
        } else {
            this.bad = cost > this.baseline + .22 ? this.bad + 1 : 0;
            if (this.bad >= 3) { this.restart(); return 0; }
            this.baseline = Math.min(this.baseline, cost);
            if (this.probe < 0) this.first = cost;
            else {
                const error = clamp((this.first - cost) * 3, .32) * this.step;
                this.driftNs = clamp(this.driftNs + error * 65, 10000);
                this.center += error;
            }
            this.center += this.driftNs / 1000;
            this.probe *= -1;
        }
        return this.move(this.center + this.probe * this.step * .11);
    }
}
