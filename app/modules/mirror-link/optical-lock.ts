// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { placeable, type PhaseFrames, type PictureFault } from './optical-detector';
import type { AppliedScan } from './scan-program';

const clamp = (v: number, n: number) => Math.max(-n, Math.min(n, v));

/** The lock searches at most this far (µs) from where it started: half a blink of 1 ms and less, far from the next row. */
const SEARCH_SPAN_US = 500;
/** The cost of a picture whose opposite strokes cancel its stripes. */
const WORST = 0;

/** The tracking loop's gains, and the drift between two observations it follows. */
const GAIN = .4, DRIFT_GAIN = .2, MAX_DRIFT_NS = 50_000;

/** The detector's plan for a drawn snake, or null when it has too few batches
 *  or too short rows to read the comb, or gaps that do not tell them apart. */
export function phaseSamplingPlan({ plan, windows, batches, periodUs }: AppliedScan) {
    const p = plan.profile, n = windows.length;
    if (plan.mode !== 'zigzag' || n < 4 || p.zigzag_rows < 12 || p.zigzag_row_duration_us < 1000) return null;
    const closes = windows.map(w => w.tOffsetUs + w.pulseUs);
    const gapsUs = closes.map((us, i) => i ? us - closes[i - 1]! : us - closes[n - 1]! + periodUs);
    if (!placeable(gapsUs)) return null;
    // Small batches cannot resolve the comb on a single frame: read the
    // rolling stack, a few times a pass.
    const stacked = p.zigzag_batch_rows < 12 || n > 8;
    const samples = stacked
        ? [1, 2, 3, 4].map(k => Math.floor(n * k / 4) - 1)
        : batches.flatMap((k, i) => k > 0 && k < n - 1 ? [i] : []);
    return { kind: 'snake-phase', rows: stacked ? p.zigzag_rows : p.zigzag_batch_rows, gapsUs, stacked, samples };
}

export type PhaseState = 'Searching' | 'Tracking' | 'No signal' | 'Out of range';

/** An eye's lock as published: `cost` of the last sample and the `best` of
 *  this search or lock, lower is better aligned. */
export type LockFeedback = PhaseFrames & {
    status: string; offsetUs: number; driftUs: number;
    cost: number | null; best: number | null; fault: PictureFault | null;
};

const signed = (us: number) => (us < 0 ? '−' : '+') + Math.abs(us).toFixed(0);

/** What the lock waits for or holds, for the hover. */
export function lockTitle(f: LockFeedback | null | undefined, rowStrideUs: number): string {
    if (!f) return 'Optical lock near the dial setting · needs 4 batches, 18 ms flyback and one LED blinking in step with the rows';
    if (f.status === 'Tracking') return `Holding ${signed(f.offsetUs)} µs from the dial · cost ${f.cost?.toFixed(2)}, best ${f.best?.toFixed(2)}`;
    const looking = ['Searching', 'No signal', 'Out of range'].includes(f.status);
    if (!looking) return f.status;
    if (!f.frames) return 'No frames from the scan yet';
    if (f.matched !== null && f.matched < .9)
        return `${Math.round(f.matched * 100)}% of the frames, ${f.spacingMs?.toFixed(1)} ms apart, follow the exposure pattern`;
    switch (f.fault) {
        case 'dark': return 'No light in the picture · put one LED in the scan, or raise the scan gain';
        case 'clipped': return 'The light reaches the edge of the view · lower the amplitude';
        case 'small': return 'Under 2 px a row · raise the amplitude or use fewer rows';
        case 'flat': return `No upright stripes · blink the LED a whole number of times in ${(rowStrideUs / 1000).toFixed(3)} ms, a row and its blank`;
    }
    if (f.status === 'Out of range') return `No phase within ${SEARCH_SPAN_US} µs lines the rows up · turn the fine phase dial, or match the LED to the rows`;
    return f.cost === null ? 'Waiting for a whole pass at this phase'
        : `Comparing phases around the dial · cost ${f.cost.toFixed(2)}, best ${f.best?.toFixed(2)}`;
}

/** A valley counts once both sides rise this much above it. */
const RISE = .05;
/** Tracking probes where the cost rises this much. */
const PROBE_RISE = .01;

/** A bounded, local extremum-seeking PLL on the scan's phase anchor. The
 * image error is unsigned: a coarse bracket finds the valley and its
 * curvature, then small probes on alternate sides of it say which way it
 * moved, and a PI loop follows, the drift of the clocks included. Each
 * observation must come from frames taken at the offset the previous one
 * returned. */
export class OpticalLock {
    private readonly step: number;
    private scan = new Map<number, number>();
    private pos = 0;
    private center = 0;
    private curvature = 0;
    private probe = 0;
    private last: { us: number; cost: number } | null = null;
    private baseline = 0;
    private bad = 0;
    state: PhaseState = 'Searching';
    offsetNs = 0;
    driftNs = 0;
    constructor(durationUs: number) {
        this.step = Math.min(60, durationUs / 85);
    }
    /** The lowest cost of this search, or of this lock. */
    get best(): number | null {
        return this.state === 'Tracking' ? this.baseline : this.scan.size ? Math.min(...this.scan.values()) : null;
    }
    private move(targetUs: number) {
        const delta = Math.round(targetUs * 1000 - this.offsetNs);
        this.offsetNs += delta;
        return delta;
    }
    private restart() {
        this.scan.clear();
        this.last = null;
        this.pos = this.probe = this.bad = this.driftNs = 0;
        this.center = this.offsetNs / 1000;
        this.state = 'Searching';
    }
    observe(cost: number | null, fault: PictureFault | null = null) {
        if (this.state === 'Out of range') return 0;
        if (fault === 'flat') cost = WORST;
        if (cost === null || !Number.isFinite(cost)) {
            this.restart();
            this.state = 'No signal';
            return 0;
        }
        return this.state === 'Tracking' ? this.track(cost) : this.search(cost);
    }
    private search(cost: number) {
        this.state = 'Searching';
        this.scan.set(this.pos, cost);
        const [best, low] = [...this.scan].sort((a, b) => a[1] - b[1])[0]!;
        const side = (sign: 1 | -1) => {
            for (let k = best + sign; this.scan.has(k); k += sign)
                if (this.scan.get(k)! - low > RISE) return { us: (k - best) * this.step, rise: this.scan.get(k)! - low };
            return null;
        };
        const l = side(-1), r = side(1);
        if (l && r) {
            // The parabola through the valley and its two sides.
            this.curvature = (r.rise / r.us - l.rise / l.us) / (r.us - l.us);
            const slope = r.rise / r.us - this.curvature * r.us;
            this.center += best * this.step + clamp(-slope / (2 * this.curvature), this.step);
            this.probe = -Math.min(this.step, Math.sqrt(PROBE_RISE / this.curvature));
            this.baseline = low;
            this.last = null;
            this.state = 'Tracking';
            return this.move(this.center + this.probe);
        }
        // Expand on the improving side. Never chase a whole-row alias.
        const reach = Math.floor(SEARCH_SPAN_US / this.step);
        const ends = [Math.max(...this.scan.keys()) + 1, Math.min(...this.scan.keys()) - 1];
        const next = (r && !l ? ends.reverse() : l || best >= 0 ? ends : ends.reverse()).find(k => Math.abs(k) <= reach);
        if (next === undefined) {
            this.state = 'Out of range';
            return this.move(this.center);
        }
        this.pos = next;
        return this.move(this.center + this.step * next);
    }
    private track(cost: number) {
        this.bad = cost > this.baseline + .22 ? this.bad + 1 : 0;
        if (this.bad >= 3) { this.restart(); return 0; }
        this.baseline = Math.min(this.baseline, cost);
        const at = { us: this.offsetNs / 1000, cost };
        if (this.last && at.us !== this.last.us) {
            const valley = (at.us + this.last.us) / 2 - (cost - this.last.cost) / (2 * this.curvature * (at.us - this.last.us));
            const error = clamp(valley - this.center, this.step);
            this.driftNs = clamp(this.driftNs + error * 1000 * DRIFT_GAIN, MAX_DRIFT_NS);
            this.center += error * GAIN;
        }
        this.last = at;
        this.center += this.driftNs / 1000;
        this.probe *= -1;
        return this.move(this.center + this.probe);
    }
}
