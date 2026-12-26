// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { placeable, type PhaseFrames, type PictureFault } from './optical-detector';
import type { AppliedScan } from './scan-program';

const clamp = (v: number, n: number) => Math.max(-n, Math.min(n, v));

/** The lock searches at most this far (µs) from the dial, or from the phase it last held: half a blink of 1 ms and less, far from the next row. */
const SEARCH_SPAN_US = 500;
/** The cost of a picture whose opposite strokes cancel its stripes. */
const WORST = 0;

/** The tracking loop's gains, and the drift between two observations it follows. */
const GAIN = .4, DRIFT_GAIN = .2, MAX_DRIFT_NS = 70_000;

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

/** The loop's states, and what keeps it from running. */
export type LockStatus = PhaseState | 'Check timing' | 'Unavailable' | 'Refused';

/** The glyph beside a status: amber where the lock is degraded, red where it stopped. */
export const LOCK_GLYPH: Record<LockStatus, 'warning' | 'fault' | null> = {
    'Searching': null,
    'Tracking': null,
    'No signal': 'warning',
    'Out of range': 'warning',
    'Check timing': 'fault',
    'Unavailable': 'fault',
    'Refused': 'fault',
};

/** An eye's lock as published: `cost` of the last sample and the `best` of
 *  this search or lock, lower is better aligned. */
export type LockFeedback = PhaseFrames & {
    status: LockStatus; offsetUs: number; driftUs: number;
    cost: number | null; best: number | null; fault: PictureFault | null;
};

/** What the emitter must show, for a snake's row stride and frame period. */
export const emitterHint = ({ strideUs, periodUs }: { strideUs: number; periodUs: number }) =>
    `One LED, half on, half off · whole blinks per ${(strideUs / 1000).toFixed(3)} ms row and per ${(periodUs / 1000).toFixed(3)} ms frame`;

/** The share of the picture's detail that opposite strokes agree on. */
const aligned = (cost: number) => `${Math.round(100 * Math.max(0, 1 - Math.exp(cost)))}%`;
const signed = (us: number) => (us < 0 ? '−' : '+') + Math.abs(us).toFixed(0);

/** What the lock waits for or holds, for the hover; without feedback, what it needs. */
export function lockTitle(f: LockFeedback | null | undefined, timing: { strideUs: number; periodUs: number }): string {
    const hint = emitterHint(timing);
    if (!f) return `Lines up opposite rows near the fine phase dial · ${hint}`;
    switch (f.status) {
        case 'Tracking': return `Rows ${f.cost === null ? '' : `${aligned(f.cost)} `}aligned, ${signed(f.offsetUs)} µs from the dial`;
        case 'Check timing': return 'The exposures cannot be told apart · use 12 rows or more, rows of 1 ms or more, 4 exposures or more a frame and a longer flyback';
        case 'Unavailable': return 'The picture of the scan could not be read · stop and start the scan';
        case 'Refused': return 'The mirror could not take the phase step · lower the amplitude, then turn the lock off and on';
    }
    if (!f.frames) return 'Waiting for the first frames of the scan';
    if (f.matched !== null && f.matched < .9)
        return `Only ${Math.round(f.matched * 100)}% of the gaps between frames (${f.spacingMs?.toFixed(1)} ms) fit the exposure pattern · raise the rows per exposure`;
    switch (f.fault) {
        case 'dark': return 'No light in the picture · put one LED in the scan, or raise the scan gain';
        case 'clipped': return 'The light reaches the edge of the view · lower the amplitude';
        case 'small': return 'The rows are under 2 px apart · raise the amplitude or use fewer rows';
        case 'flat': return `No upright stripes · ${hint}`;
    }
    if (f.status === 'Out of range') return `No phase within ${SEARCH_SPAN_US} µs of the dial, or of the last one held, lines the rows up · turn the fine phase dial · ${hint}`;
    return f.cost === null || f.best === null ? 'Waiting for a whole frame at this phase'
        : `Comparing phases around the dial · rows ${aligned(f.cost)} aligned, best ${aligned(f.best)}`;
}

/** A valley counts once both sides rise this much above it. */
const RISE = .05;
/** Scores averaged into one observation, and how many times their spread (its
 *  upper quartile over the search) a side must rise: scores that disagree at
 *  one phase show no valley. Random ones pass for one in 7000 searches. */
const LOOKS = 3, RISE_SPREADS = 3;
/** Tracking probes where the cost rises this much. */
const PROBE_RISE = .01;

/** A bounded, local extremum-seeking PLL on the scan's phase anchor. The
 * image error is unsigned: a coarse bracket finds the valley and its
 * curvature, then small probes on alternate sides of it say which way it
 * moved, and a PI loop follows, the drift of the clocks included. It strays
 * from its start no further than the search and the clocks' drift reach. Each
 * score must come from frames taken at the offset last returned. */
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
    /** Where the search starts: the phase last held. */
    private held = 0;
    /** How far from its start the lock may be. */
    private reachUs = SEARCH_SPAN_US;
    private looks: number[] = [];
    private spreads: number[] = [];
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
        this.center = this.held;
        this.state = 'Searching';
        return this.move(this.center);
    }
    private giveUp(targetUs: number) {
        this.state = 'Out of range';
        return this.move(targetUs);
    }
    observe(cost: number | null, fault: PictureFault | null = null) {
        if (this.state === 'Out of range') return 0;
        if (fault === 'flat') cost = WORST;
        if (cost === null || !Number.isFinite(cost)) {
            this.looks = [];
            const delta = this.restart();
            this.state = 'No signal';
            return delta;
        }
        if (this.state === 'No signal') this.state = 'Searching';
        this.looks.push(cost);
        if (this.looks.length < LOOKS) return 0;
        const seen = this.looks.splice(0);
        this.spreads = [...this.spreads, Math.max(...seen) - Math.min(...seen)].slice(-20);
        const mean = seen.reduce((a, b) => a + b) / LOOKS;
        return this.state === 'Tracking' ? this.track(mean) : this.search(mean);
    }
    private search(cost: number) {
        this.state = 'Searching';
        this.scan.set(this.pos, cost);
        const [best, low] = [...this.scan].sort((a, b) => a[1] - b[1])[0]!;
        const spread = [...this.spreads].sort((a, b) => a - b)[Math.floor(this.spreads.length * .75)]!;
        const needed = Math.max(RISE, RISE_SPREADS * spread);
        const side = (sign: 1 | -1) => {
            for (let k = best + sign; this.scan.has(k); k += sign)
                if (this.scan.get(k)! - low > needed) return { us: (k - best) * this.step, rise: this.scan.get(k)! - low };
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
            this.held = this.center;
            return this.move(this.center + this.probe);
        }
        // Expand on the improving side. Never chase a whole-row alias.
        const reach = Math.floor(SEARCH_SPAN_US / this.step);
        const ends = [Math.max(...this.scan.keys()) + 1, Math.min(...this.scan.keys()) - 1];
        const next = (r && !l ? ends.reverse() : l || best >= 0 ? ends : ends.reverse()).find(k =>
            Math.abs(k) <= reach && Math.abs(this.center + k * this.step) <= this.reachUs);
        if (next === undefined) return this.giveUp(this.held);
        this.pos = next;
        return this.move(this.center + this.step * next);
    }
    private track(cost: number) {
        this.bad = cost > this.baseline + .22 ? this.bad + 1 : 0;
        if (this.bad >= 3) return this.restart();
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
        this.reachUs += MAX_DRIFT_NS / 1000;
        if (Math.abs(this.center) > this.reachUs) return this.giveUp(0);
        this.held = this.center;
        this.probe *= -1;
        return this.move(this.center + this.probe);
    }
}
