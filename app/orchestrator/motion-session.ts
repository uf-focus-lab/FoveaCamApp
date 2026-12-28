// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A session's motion lease: acquired, kept calibrated for its triple across
// controller reconnects and invalidations, aimed whenever the calibration or
// the bound controller changes, and released with its pose links.
// spec: docs/spec/orchestration/controller.md#motion-session

import { loadMotionCalibration, type CalibratedTriple } from "./calibration.js";
import type { Calibration, Eye as EyeOrBoth, Target } from "core/Motion";
import { activeController, type Controller } from "./controller.js";
import { motionNode, type AcquireOptions, type LeaseFault, type MotionLease } from "./motion-node.js";
import { LINK_LOST, linkLost, OUTPUT_OFF, WAITING_LINK, statusOf, statusView, type MotionStatus, type StatusView } from "@lib/motion-status";
import { eyeRefusals, type EyeRefusals } from "@lib/mirror-refusal";
import { report } from "./diagnostics.js";
import type { Eye } from "@lib/eyes";

export interface LeaseCalibration {
  /** A calibration of this triple is on the lease. */
  readonly ready: boolean;
  /** Loads the calibration for a newly active controller or after it was
   *  invalidated, and aims at a bound controller not aimed at yet. */
  refresh(): void;
  dispose(): void;
}

export interface LeaseCalibrationOptions {
  /** Report scope. */
  owner: string;
  lease: MotionLease;
  triple: CalibratedTriple;
  /** Sends the session's current targets. */
  aim(): void;
  controller?: () => Controller | null;
  /** Session overrides applied to each loaded calibration. */
  adjust?: (calibration: Calibration) => Calibration;
}

export function keepLeaseCalibrated(opts: LeaseCalibrationOptions): LeaseCalibration {
  const { owner, lease, triple } = opts;
  const current = opts.controller ?? activeController;
  let loadedFor: Controller | null = null;
  let disposeLoaded: (() => void) | null = null;
  let ready = false;
  let loading = false;
  let aimedAt: Controller | null = null;
  let disposed = false;

  function aimAtBound(): void {
    const bound = motionNode().bound;
    if (!ready || loading || !bound?.connected || bound === aimedAt) return;
    aimedAt = bound;
    opts.aim();
  }

  async function load(controller: Controller): Promise<void> {
    disposeLoaded?.();
    disposeLoaded = null;
    loadedFor = controller;
    loading = true;
    try {
      const loaded = await loadMotionCalibration(triple, controller, () => {
        if (loadedFor === controller) loadedFor = null;
      });
      if (disposed || loadedFor !== controller) return loaded.dispose();
      loading = false;
      disposeLoaded = loaded.dispose;
      lease.setCalibration(opts.adjust?.(loaded.calibration) ?? loaded.calibration);
      ready = true;
      aimedAt = null;
      aimAtBound();
    } catch (error) {
      if (loadedFor === controller) loading = false;
      report(owner, `Mirror calibration unavailable: ${(error as Error)?.message ?? error}`);
    }
  }

  return {
    get ready() {
      return ready;
    },
    refresh() {
      if (disposed) return;
      const controller = current();
      if (controller && controller !== loadedFor) void load(controller);
      aimAtBound();
    },
    dispose() {
      disposed = true;
      ready = false;
      disposeLoaded?.();
      disposeLoaded = null;
      loadedFor = null;
    },
  };
}

export type RefusalFollower = ReturnType<typeof eyeRefusals> & {
  /** Follows on `lease`; false when refused. */
  follow(lease: MotionLease, eye: EyeOrBoth, target: Target): boolean;
};

/** Tracks refused follows per eye: `refused` gets every change, and an eye's
 *  first refusal is reported once under `owner`. */
export function followWithRefusals(owner: string, refused?: (refused: EyeRefusals) => void): RefusalFollower {
  const refusals = eyeRefusals(
    refused ?? (() => {}),
    (r) => report(owner, `Mirror target refused: ${r.detail ?? r.fault}`, "warning"),
  );
  return Object.assign(refusals, {
    follow(lease: MotionLease, eye: EyeOrBoth, target: Target): boolean {
      try {
        lease.follow(eye, target);
        refusals.accept(eye);
        return true;
      } catch (error) {
        refusals.refuse(eye, error);
        return false;
      }
    },
  });
}

/** How often a motion session looks for a new controller or a lost calibration. */
const REFRESH_MS = 33;

export interface MotionSessionOptions extends Omit<LeaseCalibrationOptions, "lease"> {
  from?: AcquireOptions["from"];
  /** Undistort pipes the lease's per-eye pose follows; unlinked before release. */
  poseLinks?: Partial<Record<Eye, string | null>>;
  /** Publishes the refused eyes on every change; cleared on release. */
  refused?: (refused: EyeRefusals) => void;
  /** True when the output is off, false once a steering step restarts motion. */
  halted?: (on: boolean) => void;
  /** Whether the output is off, for what the app shows: it ends when the output comes on again,
   *  while the mirrors still stand until the next steering step. */
  outputOff?: (off: boolean) => void;
  /** Why the mirrors stand after a halt, for an app whose mirrors follow by themselves; null once they move. */
  stands?: (status: MotionStatus | null) => void;
}

export interface MotionSession {
  readonly lease: MotionLease;
  /** A calibration of the triple is on the lease. */
  readonly calibrated: boolean;
  /** Calibrated with a connected controller bound: a follow can be planned. */
  readonly aimable: boolean;
  /** The drivers went off (switched off, disarmed, or the controller gone) and nothing steered since. */
  readonly halted: boolean;
  /** Asked before every steering step: false while the output is off or the controller gone; the
   *  first one after it returns ends the halt and sends the targets again. Without `eye` it is a
   *  command to both; an eye no command named since the halt stays at rest. */
  steerable(eye?: EyeOrBoth): boolean;
  /** Follows when aimable and steerable; false when not, or refused. `commanded` false: the
   *  target goes only to the eyes a command named since the last halt. */
  follow(eye: EyeOrBoth, target: Target, commanded?: boolean): boolean;
  /** Lets the native node `source` aim the eye while it is aimable and not
   *  halted; null ends it. The lease's own follows and it may interleave. */
  drive(eye: Eye, source: string | null): void;
  /** What a driving node was told: null when the stream took its aim. */
  answered(eye: Eye, fault: string | null): void;
  /** Resolves once calibrated; rejects "Mirror calibration unavailable" after `waitMs`. */
  ready(waitMs: number): Promise<void>;
  release(): Promise<void>;
}

const EYES: readonly Eye[] = ["L", "R"];

/** One eye's part of a pair [left, right]; null for a direction, which only both eyes can take. */
function forEye(target: Target, eye: Eye): Target | null {
  const of = EYES.indexOf(eye);
  if ("volts" in target && Array.isArray(target.volts)) return { volts: target.volts[of]! };
  if ("angles" in target && Array.isArray(target.angles)) return { angles: target.angles[of]! };
  return null;
}

/** Acquires both mirrors for `owner` and keeps them calibrated until `release`. */
export function openMotionLease(opts: MotionSessionOptions): MotionSession {
  const lease = motionNode().acquire(opts.owner, { from: opts.from });
  const undo: (() => void)[] = [];
  let released: Promise<void> | null = null;
  const release = () => released ??= (async () => {
    for (const end of undo.splice(0).reverse()) end();
    await lease.release();
  })();
  try {
    return motionSession(opts, lease, undo, release);
  } catch (error) {
    release().catch(late => report(opts.owner, `mirrors: ${(late as Error)?.message ?? late}`));
    throw error;
  }
}

/** Puts what `release` must undo on `undo` as it takes it. */
function motionSession(opts: MotionSessionOptions, lease: MotionLease, undo: (() => void)[], release: () => Promise<void>): MotionSession {
  const follower = followWithRefusals(opts.owner, opts.refused);
  undo.push(() => follower.reset());
  for (const eye of EYES) {
    const pipe = opts.poseLinks?.[eye];
    if (pipe) undo.push(lease.linkPose(eye, pipe));
  }
  let halted = false, lost = false;
  /** The eyes no command named since the last halt. */
  const resting = new Set<Eye>();
  const eyesOf = (eye: EyeOrBoth): readonly Eye[] => eye === "both" ? EYES : [eye];
  /** While the session's targets are sent again: the eyes they may go to. */
  let resending: readonly Eye[] | null = null;
  const resend = (eyes = EYES) => {
    resending = eyes;
    try {
      opts.aim();
    } finally {
      resending = null;
    }
  };
  // The first steering step after a halt sends the targets anyway.
  const calibration = keepLeaseCalibrated({ ...opts, lease, aim: () => { if (!halted) resend(); } });
  undo.push(() => calibration.dispose());
  const timer = setInterval(() => {
    calibration.refresh();
    grant();
    showOutput();
  }, REFRESH_MS);
  undo.push(() => clearInterval(timer));
  calibration.refresh();
  const aimable = () => calibration.ready && !!motionNode().bound?.connected;
  const driven = new Map<Eye, { source: string; end: (() => void) | null }>();
  undo.push(() => {
    for (const { end } of driven.values()) end?.();
    driven.clear();
  });
  /** Holds a link for each driven eye exactly while it may move: a halt has
   *  already ended the link in the stream. */
  const grant = () => {
    for (const [eye, it] of driven)
      if (halted || !aimable()) {
        it.end?.();
        it.end = null;
      } else it.end ??= lease.drive(eye, it.source);
  };
  let off = false, standing = "null";
  const showOutput = () => {
    const node = motionNode(), next = !node.actuationPermitted || off && node.enabling;
    if (next !== off) {
      off = next;
      opts.outputOff?.(off);
    }
    const status: MotionStatus | null = off ? { kind: "halted" } : !halted ? null
      : !node.bound?.connected ? { kind: "halted", detail: LINK_LOST } : { kind: "waiting", detail: lost ? WAITING_LINK : null };
    const key = JSON.stringify(status);
    if (key === standing) return;
    standing = key;
    opts.stands?.(status);
  };
  const setHalted = (on: boolean) => {
    if (on === halted) return;
    halted = on;
    if (on) for (const eye of EYES) resting.add(eye);
    grant();
    showOutput();
    opts.halted?.(on);
  };
  undo.push(lease.onFault(f => {
    if (f.source !== "actuation" || f.kind === "refused") return;
    lost = f.kind === "closed";
    setHalted(true);
  }));
  setHalted(!motionNode().actuationPermitted);
  /** A command to `eyes`: false while they cannot move. `send`: an eye it wakes gets its target now. */
  const command = (eyes: readonly Eye[], send: boolean) => {
    if (!motionNode().actuationPermitted) setHalted(true);
    else if (!halted || motionNode().bound?.connected) {
      const woken = eyes.filter(eye => resting.delete(eye));
      if (halted) {
        setHalted(false);
        resend();
      } else if (send && woken.length) resend(woken);
    }
    return !halted;
  };
  return {
    lease,
    get calibrated() {
      return calibration.ready;
    },
    get aimable() {
      return aimable();
    },
    get halted() {
      return halted;
    },
    steerable: (eye = "both") => resending ? !halted : command(eyesOf(eye), true),
    follow(eye, target, commanded = true) {
      const eyes = eyesOf(eye);
      if (!aimable() || !(resending || !commanded ? !halted : command(eyes, false))) return false;
      const moving = eyes.filter(e => !resting.has(e) && (!resending || resending.includes(e)));
      if (moving.length === eyes.length) return follower.follow(lease, eye, target);
      if (!moving.length) return false;
      const part = forEye(target, moving[0]!);
      return part ? follower.follow(lease, moving[0]!, part) : !resting.size && follower.follow(lease, eye, target);
    },
    drive(eye, source) {
      driven.get(eye)?.end?.();
      driven.delete(eye);
      if (!source) return;
      driven.set(eye, { source, end: null });
      grant();
    },
    answered(eye, fault) {
      if (fault) follower.refuse(eye, { code: fault });
      else follower.accept(eye);
    },
    async ready(waitMs) {
      for (const deadline = performance.now() + waitMs; !calibration.ready && performance.now() < deadline;)
        await new Promise(resolve => setTimeout(resolve, REFRESH_MS));
      if (!calibration.ready) throw new Error("Mirror calibration unavailable");
    },
    release,
  };
}

/** `openMotionLease` released by the activation scope's teardown. */
export function useMotionLease(scope: { defer(cleanup: () => void | Promise<void>): void },
                               opts: MotionSessionOptions): MotionSession {
  const session = openMotionLease(opts);
  scope.defer(() => session.release());
  return session;
}

/** A status shows at least this long before an accepted call clears it. */
const STATUS_HOLD_MS = 2000;

export interface LeaseStatus {
  /** Runs a lease call: a throw becomes the status (reported once per label
   *  until it is accepted again) and false; an accepted call clears a status
   *  older than the hold. `halted` stands until the output is on. */
  run(label: string, fn: () => void): boolean;
  fault(f: LeaseFault): void;
  halted(on: boolean): void;
  set(status: MotionStatus | null): void;
  current(): StatusView | null;
}

/** Why a command cannot move the mirrors after a halt; null = it can. */
export function haltBlock(): string | null {
  const node = motionNode();
  return !node.actuationPermitted ? OUTPUT_OFF : !node.bound?.connected ? `${LINK_LOST}.` : null;
}

/** The same, from the status an app publishes. */
export const haltReason = (status: StatusView) => linkLost(status) ? `${LINK_LOST}.` : OUTPUT_OFF;

/** Why `follow` cannot run, from what the app publishes; null = it can. */
export function followBlock({ ready, motion_status }: { ready: boolean; motion_status: StatusView | null }): string | null {
  return !ready ? "The app is not ready." : motion_status?.kind === "halted" ? haltReason(motion_status) : null;
}

/** The fault cleared every program: nothing plays until a lease asks again. */
export function endsPrograms({ source, kind }: LeaseFault): boolean {
  return source === "actuation" ? kind !== "refused" : source === "planner" && (kind === "closed" || kind === "hostStale");
}

export function leaseFaultStatus(f: LeaseFault): MotionStatus {
  if (f.source === "actuation") return { kind: f.kind === "halted" ? "halted" : "output", detail: f.detail };
  if (f.kind === "plan" && f.detail) return { kind: "refused", eye: f.lane, fault: f.detail };
  return { kind: "stream", eye: f.lane, fault: f.kind, detail: "detail" in f ? f.detail : null };
}

/** One session's motion status, published on every change. */
export function createLeaseStatus(owner: string, publish: (view: StatusView | null) => void,
                                  now: () => number = () => performance.now()): LeaseStatus {
  let view: StatusView | null = null;
  let since = 0;
  const reported = new Set<string>();
  const set = (status: MotionStatus | null) => {
    if (view?.kind === "halted" && status && status.kind !== "halted" && status.kind !== "waiting") return;
    const next = status && statusView(status);
    since = now();
    if (next?.text === view?.text && next?.title === view?.title) return;
    view = next;
    publish(view);
  };
  return {
    run(label, fn) {
      try {
        fn();
        reported.delete(label);
        if (view && view.kind !== "halted" && now() - since >= STATUS_HOLD_MS) set(null);
        return true;
      } catch (error) {
        const status = statusOf(error);
        if (!reported.has(label)) report(owner, `${label}: ${statusView(status).title}`, "warning");
        reported.add(label);
        set(status);
        return false;
      }
    },
    fault: f => set(leaseFaultStatus(f)),
    halted(on) {
      if (on) set({ kind: "halted" });
      else if (view?.kind === "halted") set(null);
    },
    set,
    current: () => view,
  };
}
