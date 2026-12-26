// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { placeable } from './optical-detector';
import type { AppliedScan } from './scan-program';

const clamp = (v: number, n: number) => Math.max(-n, Math.min(n, v));

/** The lock searches at most this far from where it started. */
const SEARCH_SPAN_NS = 300_000;

/** The detector's plan for a drawn snake, or null when it has too few batches
 *  or too short rows to read the comb, or gaps that do not tell them apart. */
export function phaseSamplingPlan({ plan, windows, periodUs }: AppliedScan) {
    const p = plan.profile, batches = windows.length;
    if (plan.mode !== 'zigzag' || batches < 4 || p.zigzag_rows < 12 || p.zigzag_row_duration_us < 1000) return null;
    const opens = windows.map(w => ((w.tOffsetUs % periodUs) + periodUs) % periodUs);
    // The batches in the order they are exposed: with alternate frames, the
    // even ones of one frame, then the odd ones of the next.
    const order = opens.map((_, k) => k).sort((a, b) => opens[a]! - opens[b]!);
    const gapsUs = order.map((k, i) =>
        opens[k]! - opens[order[(i + batches - 1) % batches]!]! + (i ? 0 : periodUs));
    if (!placeable(gapsUs)) return null;
    // Small batches cannot resolve the comb on a single frame. Read the
    // fresh central region of the rolling stack.
    const stacked = p.zigzag_batch_rows < 12 || batches > 8;
    const fresh = Math.min(batches - 2, Math.floor(batches * .8));
    const samples = stacked
        ? [order.findLastIndex(k => k <= fresh)]
        : order.flatMap((k, i) => k > 0 && k < batches - 1 ? [i] : []);
    return { kind: 'snake-phase', rows: stacked ? p.zigzag_rows : p.zigzag_batch_rows, gapsUs, stacked, samples };
}

export type PhaseState = 'Searching' | 'Tracking' | 'No signal' | 'Out of range';
/** A bounded, local extremum-seeking PLL on the scan's phase anchor. The
 * image error is unsigned. Compare nearby phases for the sign, first over a
 * coarse bracket, then with a small symmetric timing probe and PI tracking
 * of clock drift. Each observation must come from frames taken at the
 * offset the previous one returned. */
export class OpticalLock {
    private readonly step: number;
    private scan = new Map<number, number>();
    private pos = 0;
    private probe = 0;
    private first = 0;
    private center = 0;
    private baseline = 0;
    private bad = 0;
    state: PhaseState = 'Searching';
    offsetNs = 0;
    driftNs = 0;
    constructor(durationUs: number) {
        this.step = Math.min(60, durationUs / 85);
    }
    private move(targetUs: number) {
        const delta = Math.round(clamp(targetUs * 1000 - this.offsetNs, SEARCH_SPAN_NS));
        this.offsetNs += delta;
        return delta;
    }
    private restart() {
        this.scan.clear();
        this.pos = this.probe = this.bad = this.driftNs = 0;
        this.center = this.offsetNs / 1000;
        this.state = 'Searching';
    }
    observe(cost: number | null) {
        if (this.state === 'Out of range') return 0;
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
                    .find(k => Math.abs(k) <= 5 && Math.abs(k-this.pos)*this.step <= SEARCH_SPAN_NS / 1000 && !this.scan.has(k));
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
