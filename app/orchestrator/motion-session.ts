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
import type { Calibration, Eye as EyeOrBoth, Shortfall, Target } from "core/Motion";
import { activeController, type Controller } from "./controller.js";
import { motionNode, type AcquireOptions, type LeaseFault, type MotionLease } from "./motion-node.js";
import { LINK_LOST, linkLost, OUTPUT_OFF, WAITING_LINK, statusOf, statusView, type MotionStatus, type StatusView } from "@lib/motion-status";
import { eyeRefusals, isShort, type EyeRefusals } from "@lib/mirror-refusal";
import { report } from "./diagnostics.js";
import { EYES, type Eye } from "@lib/eyes";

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
  /** Sends the session's current targets again, of `eyes` at least. **Only sends: it wakes no eye.** */
  aim(eyes: readonly Eye[]): void;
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
    opts.aim(EYES);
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
  /** Follows on `lease`; false when refused, or when every eye it names stands. */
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
      const named = (eyes: readonly Eye[]) => eyes.length === 1 ? eyes[0]! : eye;
      try {
        const sent = lease.follow(eye, target);
        if (sent.length) refusals.accept(named(sent));
        return sent.length > 0;
      } catch (error) {
        refusals.refuse(named(lease.moving(eye)), error);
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
  /** Gets `lease.shortfall` whenever it changes, by a command or by another range, and zero at the release. */
  shortfall?: (volts: Shortfall) => void;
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
  /** Both eyes stand: the drivers went off (switched off, disarmed, or the controller gone) and nothing steered since. */
  readonly halted: boolean;
  /** **A command names `eye`, both without one: it wakes them**, and each eye it wakes gets its target again.
   *  False while the output is off or the controller gone. What `aim` reaches reads `halted` instead. */
  steerable(eye?: EyeOrBoth): boolean;
  /** Only sends, to the eyes that do not stand; false when not aimable, sent to none, or refused. */
  follow(eye: EyeOrBoth, target: Target): boolean;
  /** Lets the native node `source` aim the eye while it is aimable and not
   *  halted; null ends it. The lease's own follows and it may interleave. */
  drive(eye: Eye, source: string | null): void;
  /** What a driving node was told: null when the stream took its aim. */
  answered(eye: Eye, fault: string | null): void;
  /** Resolves once calibrated; rejects "Mirror calibration unavailable" after `waitMs`. */
  ready(waitMs: number): Promise<void>;
  release(): Promise<void>;
}

/** Sends both eyes to a target a measurement needs them on; false when it was not sent, or an eye stops short of it. */
export const followsFully = (held: Pick<MotionSession, "follow" | "lease">, target: Target): boolean =>
  held.follow("both", target) && !EYES.some(eye => isShort(held.lease.shortfall[eye]));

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
  if (opts.shortfall) lease.onShortfall(opts.shortfall);
  undo.push(() => follower.reset());
  for (const eye of EYES) {
    const pipe = opts.poseLinks?.[eye];
    if (pipe) undo.push(lease.linkPose(eye, pipe));
  }
  let lost = false;
  // The first steering step after a halt sends the targets anyway.
  const calibration = keepLeaseCalibrated({ ...opts, lease, aim: (eyes) => { if (!lease.halted) opts.aim(eyes); } });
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
      if (!lease.moving(eye).length || !aimable()) {
        it.end?.();
        it.end = null;
      } else it.end ??= lease.drive(eye, it.source);
  };
  let off = false, shown = "null";
  const showOutput = () => {
    const node = motionNode(), next = !node.actuationPermitted || off && node.enabling;
    if (next !== off) {
      off = next;
      opts.outputOff?.(off);
    }
    const status: MotionStatus | null = off ? { kind: "halted" } : !lease.halted ? null
      : !node.bound?.connected ? { kind: "halted", detail: LINK_LOST } : { kind: "waiting", detail: lost ? WAITING_LINK : null };
    const key = JSON.stringify(status);
    if (key === shown) return;
    shown = key;
    opts.stands?.(status);
  };
  let told = false;
  /** After an eye began to stand, or woke. */
  const changed = () => {
    grant();
    const { halted } = lease;
    if (halted === told) return;
    told = halted;
    showOutput();
    opts.halted?.(halted);
  };
  undo.push(lease.onFault(f => {
    if (f.source !== "actuation" || f.kind === "refused") return;
    lost = f.kind === "closed";
    changed();
  }));
  changed();
  return {
    lease,
    get calibrated() {
      return calibration.ready;
    },
    get aimable() {
      return aimable();
    },
    get halted() {
      return lease.halted;
    },
    steerable(eye = "both") {
      if (lease.halted && !motionNode().bound?.connected) return false;
      const woken = lease.wake(eye);
      if (woken.length) {
        changed();
        opts.aim(woken);
      }
      return !lease.halted;
    },
    follow: (eye, target) => aimable() && follower.follow(lease, eye, target),
    drive(eye, source) {
      driven.get(eye)?.end?.();
      driven.delete(eye);
      if (!source) return;
      driven.set(eye, { source, end: null });
      grant();
    },
    answered(eye, fault) {
      if (fault) follower.refuse(eye, { code: fault });
      else {
        follower.accept(eye);
        if (opts.shortfall) lease.judge();
      }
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
