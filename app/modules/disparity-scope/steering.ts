// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The vergence quantities as the session writes them: their limits, when a silent tracker
// counts as stalled, and when the loop stops and what it says.
// spec: docs/spec/application/disparity-scope.md#actuation

import { clamp } from "@lib/util/math";
import type { Point2d, Size } from "core/Geometry";
import type { VergenceResult } from "core/Tracker";
import type { PidReadout, Tuning } from "./contract";

export { EYES } from "@lib/eyes";

/** Both eyes on the target's ray, parallel. */
export const ZERO_DOF: PidReadout = { verge: 0, panX: 0, panY: 0, v_shift: 0 };

export function clampDof(d: PidReadout, limit: { pan: number; verge: number; v_shift: number }): PidReadout {
  return {
    verge: clamp(d.verge, [0, limit.verge]),
    panX: clamp(d.panX, [-limit.pan, limit.pan]),
    panY: clamp(d.panY, [-limit.pan, limit.pan]),
    v_shift: clamp(d.v_shift, [-limit.v_shift, limit.v_shift]),
  };
}

/** The nearest point of a frame. */
export const inFrame = ({ x, y }: Point2d, { width, height }: Size): Point2d => ({ x: clamp(x, [0, width]), y: clamp(y, [0, height]) });

/** Where the loop stood when the last window went: a reloaded one goes on from there. */
export interface Stood {
  /** In the wide frame; null before the first visit. */
  aim: Point2d | null;
  /** The state `target` then. */
  target: Point2d | null;
  dof: PidReadout;
  /** The Verge the operator wrote last, null after a reset. */
  verge: number | null;
  /** Since the loop last got nearer (spec §freeze-window); null: corrections were on hold. */
  idleMs: number | null;
}

/** A drag holds the eyes parallel, and its release would have brought the Verge back. */
export function leaving(
  { dragging, windowStart, now, ...at }: Omit<Stood, "idleMs"> & { dragging: boolean; windowStart: number; now: number },
): Stood {
  const verge = dragging ? at.verge ?? at.dof.verge : at.dof.verge;
  return { ...at, dof: { ...at.dof, verge }, idleMs: windowStart === HELD ? null : now - windowStart };
}

/** The start of the freeze window of a loop that stood like this. */
export const windowSince = (idleMs: Stood["idleMs"], now: number): number => idleMs === null ? HELD : now - idleMs;

/** A target set while the app was closed counts as a click at the opening. */
export const reopening = (left: Stood, target: Point2d | null): Stood => left.aim && target !== left.target
  ? { aim: null, target: null, dof: { ...ZERO_DOF, verge: left.verge ?? 0 }, verge: left.verge, idleMs: 0 } : left;

/** The first of `types` that starts, and why the ones before it did not. */
export function startFirst<T>(types: readonly T[], start: (type: T) => void): { running: T | null; faults: { type: T; error: unknown }[] } {
  const faults: { type: T; error: unknown }[] = [];
  for (const type of types) {
    try {
      start(type);
      return { running: type, faults };
    } catch (error) {
      faults.push({ type, error });
    }
  }
  return { running: null, faults };
}

/** The quantities `keys` of `d`: a write names only what it changes. */
export const pick = (d: PidReadout, keys: readonly (keyof PidReadout)[]): Partial<PidReadout> =>
  Object.fromEntries(keys.map(key => [key, d[key]]));

/** What the control law keeps to: the operator's tuning, the wide lens and the limits. */
export function lawOf<L>({ undistort, tuning: { min_score, pan, depth, v_shift }, baselineMm, limits }: {
  undistort: { focal: Point2d; center: Point2d } | null; tuning: Tuning; baselineMm: number; limits: L;
}) {
  return {
    lens: undistort ? { focal: { ...undistort.focal }, center: { ...undistort.center } } : undefined,
    baselineMm, share: { pan, verge: depth, v_shift }, limits, minScore: min_score,
  };
}

/** About five tracker periods: ten misses cover only a tracker that still answers. */
export const TRACKER_STALL_DEADLINE_MS = 150;

/** An age from a broken clock counts as stalled. */
export const trackerResultStale = (ageMs: number, deadlineMs = TRACKER_STALL_DEADLINE_MS): boolean =>
  !(ageMs >= 0 && ageMs <= deadlineMs);

/** The start of the freeze window of a loop on hold (spec §freeze-window). */
export const HELD = -Infinity;

/** Activity starts the window again; a manual hold outlives it. */
export const afterActivity = (windowStart: number, now: number): number => windowStart === HELD ? HELD : now;

/** Vergence corrects nothing: switched off (`timeout` below 0), or on a manual hold.
 *  Drags and sliders still steer, and a live tracker is still followed. */
export const vergenceDisabled = ({ timeout, windowStart }: { timeout: number; windowStart: number }): boolean =>
  timeout < 0 || windowStart === HELD;

/** No correction is due any more. A tracker, armed or finding, suspends the timeout; 0 = none. */
export function frozen(t: { timeout: number; windowStart: number; tracking: boolean; now: number }): boolean {
  if (vergenceDisabled(t)) return true;
  if (t.tracking || t.timeout === 0) return false;
  return t.now - t.windowStart > t.timeout;
}

/** An error counts as less only by this much, so that noise is no progress. */
const CONVERGING = 0.95;

/** Whether the loop still converges: the error is less than ever since the last write or restart. */
export function createConvergence() {
  let least = Infinity, leastOf = 0;
  return {
    restart(): void { least = Infinity; },
    nearer({ set, error }: Pick<VergenceResult, "set" | "error">): boolean {
      if (!error) return false;
      if (set !== leastOf) leastOf = set, least = Infinity;
      const now = Math.hypot(error.panX, error.panY, error.verge, error.v_shift);
      if (!(now < CONVERGING * least)) return false;
      least = now;
      return true;
    },
  };
}

/** What the loop says of the last pair. */
export function pairStatus({ verdict, settled }: Pick<VergenceResult, "verdict" | "settled">, t: {
  calibrated: boolean; manual: boolean; timeout: number; windowStart: number; trackerActive: boolean; frozen: boolean;
}): string {
  if (!t.calibrated) return "no calibration";
  if (t.manual) return "manual";
  if (vergenceDisabled(t)) {
    const base = t.timeout < 0 ? "auto off" : "held";
    return t.trackerActive ? `${base} · following` : base;
  }
  if (t.frozen) return "frozen";
  if (verdict === "not following") return "mirrors not following";
  return verdict === "low score" || verdict === "ambiguous" ? verdict : settled ? "locked" : "hunting";
}

/** What a result says of the tracker the loop follows: `lost`, a new sight of it
 *  (`found`), or nothing: it is of another run, or the result is known. */
export function trackerNews(
  { follow, lost, tracking, results }: Pick<VergenceResult["track"], "follow" | "lost" | "tracking" | "results">,
  t: { following: boolean; run: number; seen: number },
): "lost" | "found" | null {
  if (!t.following || follow !== t.run) return null;
  if (lost) return "lost";
  return tracking && results !== t.seen ? "found" : null;
}

/** Sends the lanes to follow their tracks, and again until they took it: a follow
 *  refused with the drivers off is checked against the resting profile's range. */
export function createTrackFollow({ steerable, follow, energized }: {
  steerable(): boolean;
  /** Whether both lanes took it. */
  follow(): boolean;
  /** Resolves once the drivers are on, to whether the lease is still the one asked, and no halt came; null without one. */
  energized(): Promise<boolean> | null;
}) {
  let sent = false, following = false;
  const attempt = () => following = steerable() && follow();
  return {
    start(): void {
      sent = true;
      if (!attempt()) energized()?.then(same => { if (same && !following) attempt(); }, () => {});
    },
    /** On a steer and on a pair. */
    again(): void { if (sent && !following) attempt(); },
    halted(): void { following = false; },
    end(): void { sent = following = false; },
  };
}
