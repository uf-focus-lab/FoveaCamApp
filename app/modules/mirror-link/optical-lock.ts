// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { placeable, type PhaseFrames, type PictureFault } from './optical-detector';
import type { AppliedScan } from './scan-program';

/** Blinks in one row and its blank the steps are sized for; other whole numbers take more of them. */
const BLINKS_PER_ROW = 4;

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

/** The way that helped last, and whether a correction while tracking showed it: that is the way the clocks drift. */
export interface ClockDrift { way: number; known: boolean }
export const unknownDrift = (): ClockDrift => ({ way: 1, known: false });
export type PhaseState = 'Searching' | 'Tracking' | 'Unreadable' | 'Out of range';

/** The loop's states, and what keeps it from running. */
export type LockStatus = PhaseState | 'Check timing' | 'Unavailable' | 'Refused';

const LOCK_GLYPH: Record<LockStatus, 'warning' | 'fault' | null> = {
    'Searching': null,
    'Tracking': null,
    'Unreadable': 'warning',
    'Out of range': 'warning',
    'Check timing': 'fault',
    'Unavailable': 'fault',
    'Refused': 'fault',
};

/** An eye's lock as published: `misaligned` of the last sample, 0 to 1. */
export type LockFeedback = PhaseFrames & {
    status: LockStatus; offsetUs: number;
    misaligned: number | null; fault: PictureFault | null;
};

/** Whether too few of the gaps between frames fit the exposure pattern to know their places. */
const misfit = (f: LockFeedback) => f.frames > 0 && f.matched !== null && f.matched < .9;

/** The glyph beside a status: amber where the lock needs help, red where it stopped. */
export const lockGlyph = (f: LockFeedback) => LOCK_GLYPH[f.status] ?? (f.status === 'Searching' && misfit(f) ? 'warning' : null);

/** What the emitter must show, for a snake's row stride and frame period. */
export const emitterHint = ({ strideUs, periodUs }: { strideUs: number; periodUs: number }) =>
    `One LED, half on, half off · whole blinks per ${(strideUs / 1000).toFixed(3)} ms row and per ${(periodUs / 1000).toFixed(3)} ms frame`;

const aligned = (misaligned: number) => `${Math.round(100 * (1 - misaligned))}%`;
/** How far off that is, in time: antiphase is a quarter blink. */
const offBy = (misaligned: number, strideUs: number) => `${Math.round(misaligned * strideUs / BLINKS_PER_ROW / 4)} µs off`;
const signed = (us: number) => (us < 0 ? '−' : '+') + Math.abs(us).toFixed(0);

/** What the lock waits for or holds, for the hover; without feedback, what it needs. */
export function lockTitle(f: LockFeedback | null | undefined, timing: { strideUs: number; periodUs: number }): string {
    const hint = emitterHint(timing);
    if (!f) return `Lines up opposite rows near the fine phase dial · ${hint}`;
    switch (f.status) {
        case 'Tracking': return `Rows ${f.misaligned === null ? '' : `${aligned(f.misaligned)} `}aligned${f.misaligned === null ? '' : ` (${offBy(f.misaligned, timing.strideUs)})`}, ${signed(f.offsetUs)} µs from the dial`;
        case 'Check timing': return 'The exposures cannot be told apart · use 12 rows or more, rows of 1 ms or more, 4 exposures or more a frame and a longer flyback';
        case 'Unavailable': return 'The picture of the scan could not be read · stop and start the scan';
        case 'Refused': return 'The mirror could not take the phase step · lower the amplitude, then turn the lock off and on';
    }
    if (!f.frames) return 'Waiting for the first frames of the scan';
    if (misfit(f))
        return `Only ${Math.round(f.matched! * 100)}% of the gaps between frames (${f.spacingMs?.toFixed(1)} ms) fit the exposure pattern · raise the rows per exposure`;
    switch (f.fault) {
        case 'dark': return 'No light in the picture · put one LED in the scan, or raise the scan gain';
        case 'room': return 'Only even light, no blinking LED · put one LED in the scan, darken the room or lower the scan gain';
        case 'saturated': return 'The light is saturated · lower the scan gain';
        case 'uneven': return 'The stripes are not as wide as their gaps · lower the scan gain, or light the LED half of the time';
        case 'clipped': return 'The light reaches the edge of the view · lower the amplitude';
        case 'small': return 'The rows are under 2 px apart · raise the amplitude or use fewer rows';
    }
    if (f.status === 'Out of range') return `No phase near the dial lines the rows up · ${hint}`;
    return f.misaligned === null ? 'Waiting for a whole frame at this phase' : `Stepping the phase · rows ${aligned(f.misaligned)} aligned (${offBy(f.misaligned, timing.strideUs)})`;
}

/** Misaligned by no more than this, twice in a row, the lock tracks; by more, it does not. */
const GOOD = .3;
/** The lock corrects from here on: well above the blur of a picture that is aligned. */
const CORRECT = .125;

/** A picture says how far off the phase is, not which way. So step by that
 *  far, the way that helped last; if the next picture is worse, go as far the
 *  other way. `Tracking` always rests on pictures taken at the phase flown,
 *  and is given up before a step that could leave its bound. Each sample must
 *  come from frames taken at the offset last returned. */
export class OpticalLock {
    /** The phase error of rows in antiphase: a quarter blink. */
    private readonly antiphaseNs: number;
    private step: { fromNs: number; farNs: number; misaligned: number; turned: boolean } | null = null;
    private good = 0;
    private failures = 0;
    /** The phase last tracked, or the start. */
    private heldNs = 0;
    state: PhaseState = 'Searching';
    offsetNs = 0;
    constructor(strideUs: number, private readonly drift: ClockDrift = unknownDrift()) {
        this.antiphaseNs = strideUs * 1000 / BLINKS_PER_ROW / 4;
    }
    /** The scan or the picture was edited: only pictures from here on count. */
    restart() {
        this.heldNs = this.offsetNs;
        this.settle('Searching', this.offsetNs);
    }
    private move(targetNs: number) {
        const delta = Math.round(targetNs - this.offsetNs);
        this.offsetNs += delta;
        return delta;
    }
    private settle(state: PhaseState, targetNs: number) {
        this.state = state;
        this.step = null;
        this.good = this.failures = 0;
        return this.move(targetNs);
    }
    /** The phase step (ns) this sample asks for. */
    observe(misaligned: number | null): number {
        if (misaligned === null) return this.settle('Unreadable', this.offsetNs);
        if (this.state === 'Out of range' && misaligned > GOOD) return 0;
        this.good = misaligned <= GOOD ? this.good + 1 : 0;
        this.state = this.good > 1 ? 'Tracking' : 'Searching';
        const step = this.step;
        this.step = null;
        if (step && misaligned >= step.misaligned) {
            if (!step.turned) {
                this.step = { ...step, turned: true };
                return this.move(step.fromNs - step.farNs);
            }
            // Neither way is better.
            if (step.misaligned > GOOD && ++this.failures > 1) return this.settle('Out of range', this.heldNs);
            return this.move(step.fromNs);
        }
        if (step) {
            this.failures = 0;
            this.drift.way = Math.sign(step.turned ? -step.farNs : step.farNs);
            this.drift.known ||= 2 * step.misaligned <= GOOD;
        }
        if (this.state === 'Tracking') this.heldNs = this.offsetNs;
        if (misaligned <= CORRECT) return 0;
        if (2 * misaligned > GOOD) {
            this.state = 'Searching';
            this.good = 0;
        }
        // Where the first round helped neither way, the blink may be shorter.
        const farNs = this.drift.way * misaligned * this.antiphaseNs / 2 ** this.failures;
        // Half of it while tracking does not know the way yet: the wrong one keeps within bounds too.
        const byNs = this.state === 'Tracking' && !this.drift.known ? farNs / 2 : farNs;
        // The rows line up again every half blink: further out is another row's.
        if (Math.abs(this.offsetNs + farNs - this.heldNs) > 2 * this.antiphaseNs) return this.settle('Out of range', this.heldNs);
        this.step = { fromNs: this.offsetNs, farNs, misaligned, turned: false };
        return this.move(this.offsetNs + byNs);
    }
}
