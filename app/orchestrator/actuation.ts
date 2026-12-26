// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The one owner of the MEMS driver enable. Every change runs on one serialized
// chain: drivers are wanted on while the operator allows it, the process is
// not quiescing and at least one motion lease has asked to energize.
// spec: docs/spec/orchestration/controller.md#actuation-arbiter

import { setTimeout as sleep } from "node:timers/promises";
import type { Profile } from "core/Controller";
import { report } from "./diagnostics.js";

/** What the arbiter needs of a controller. `enabled` reads true from the
 *  moment ENABLE is sent until a DISABLE is acknowledged. */
export interface Actuator {
  readonly connected: boolean;
  readonly enabled: boolean;
  /** Connecting had to switch the drivers off. */
  readonly foundOn?: boolean;
  enable(profile?: Profile): Promise<void>;
  disable(): Promise<void>;
}

export interface ActuationLease {
  readonly owner: string;
  /** The profile it asked for, while the drivers run on another request. */
  readonly missed: Profile | null;
  /** Resolves once the drivers are on for this lease; rejects when they may
   *  not be (operator off, quiescing, no device, failed ENABLE). */
  energize(): Promise<void>;
  /** Ends the lease; the last one out disables the drivers and rejects when
   *  the disable was not acknowledged. */
  release(): Promise<void>;
}

export interface ActuationOptions {
  /** Asks for the baseline profile. It is chosen when the output is switched on: `missed` says
   *  that this lease came later than that, the controller's grant what was applied. */
  profile?: "baseline";
}

const DISABLE_ATTEMPTS = 2;
export const REPLY_TIMEOUT_MS = 750;
/** The controller refuses to power up sooner after it did, or after a disarm finished (`Limits.h`). */
const ENABLE_INTERVAL_MS = 500;

export class ActuationArbiter {
  private device: Actuator | null = null;
  /** Leases that asked to energize and were not released since. */
  private readonly energized = new Set<ActuationLease>();
  private readonly baseline = new WeakSet<ActuationLease>();
  /** The profile requested when the drivers were switched on. */
  private onProfile: Profile = "lifted";
  private operatorOn = true;
  private quiesced = false;
  /** ENABLE was acknowledged and no DISABLE was sent since. */
  private on = false;
  /** A device went away while possibly energized. */
  private unconfirmed = false;
  /** When the last ENABLE or DISABLE was answered or given up, whatever the device. */
  private lastSwitch = -Infinity;
  private waiting: AbortController | null = null;
  /** Told when an ENABLE starts and ends waiting for its time. */
  onEnabling: (() => void) | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly replyTimeoutMs: number;

  constructor(opts: { replyTimeoutMs?: number } = {}) {
    this.replyTimeoutMs = opts.replyTimeoutMs ?? REPLY_TIMEOUT_MS;
  }

  get permitted(): boolean {
    return this.operatorOn && !this.quiesced;
  }

  /** ENABLE was acknowledged and no DISABLE was sent since. */
  get driving(): boolean {
    return this.on;
  }

  /** The drivers go on once the controller takes an ENABLE again. */
  get enabling(): boolean {
    return !!this.waiting;
  }

  /** A freshly connected device; connecting already disabled it. */
  bind(device: Actuator): void {
    this.device = device;
    if (device.foundOn) this.lastSwitch = performance.now();
    this.on = false;
    this.unconfirmed = false;
  }

  /** Detach the device, disabling it first. True when the disable was
   *  acknowledged, or the device was known to be off. */
  unbind(): Promise<boolean> {
    const c = this.device;
    this.device = null;
    this.on = false;
    this.energized.clear();
    this.cutWait();
    if (!c) return Promise.resolve(true);
    return this.serialize(async () => {
      const off = c.connected ? await this.disarm(c) : !c.enabled;
      if (!off) this.unconfirmed = true;
      return off;
    });
  }

  acquire(owner: string, opts: ActuationOptions = {}): ActuationLease {
    let released = false;
    const missed = () => (this.on && this.energized.has(lease) && this.asked(lease) !== this.onProfile ? this.asked(lease) : null);
    const lease: ActuationLease = {
      owner,
      get missed() {
        return missed();
      },
      energize: async () => {
        if (released) throw new Error(`The ${owner} actuation lease was released`);
        if (!this.permitted) throw new Error("Mirror output is disabled");
        this.energized.add(lease);
        let error = await this.serialize(() => this.reconcile());
        // Off and on again during the wait: the passes that queued switch on.
        if (!error && !this.on && !released && this.permitted) error = await this.serialize(() => this.reconcile());
        if (error) throw error;
        if (released || !this.on) throw new Error("Mirror output is not enabled");
      },
      release: async () => {
        if (released) return;
        released = true;
        if (!this.energized.delete(lease)) return;
        this.cutWait();
        const error = await this.serialize(() => this.reconcile());
        if (error) throw error;
      },
    };
    if (opts.profile === "baseline") this.baseline.add(lease);
    return lease;
  }

  /** The operator's switch. Off is a latch: it disables now and blocks every
   *  enable until the operator switches on again. Throws when the switch did
   *  not take: a disable or a wanted enable was not acknowledged. */
  async operator(on: boolean): Promise<void> {
    this.operatorOn = on;
    this.cutWait();
    const error = await this.serialize(async () => {
      const c = this.device;
      if (!on && c?.connected && !(await this.disarm(c)))
        return new Error("Mirror output did not disable");
      return this.reconcile();
    });
    if (error) throw error;
  }

  /** Latch every enable off for good and disable the device. True only for
   *  an acknowledged disable, or when nothing could be energized. */
  quiesce(): Promise<boolean> {
    this.quiesced = true;
    this.cutWait();
    return this.serialize(async () => {
      const c = this.device;
      if (!c) return !this.unconfirmed;
      if (!c.connected) return !c.enabled && !this.unconfirmed;
      return (await this.disarm(c)) && !this.unconfirmed;
    });
  }

  /** Once every change asked for so far is done: true when a DISABLE was
   *  acknowledged since the last ENABLE, or nothing could be energized. */
  disarmed(): Promise<boolean> {
    return this.serialize(async () => !this.device?.enabled && !this.unconfirmed);
  }

  private wanted(): boolean {
    return this.permitted && this.energized.size > 0;
  }

  /** What the drivers do not run on though an energized lease asked for it. */
  get missed(): Profile | null {
    for (const lease of this.energized) if (lease.missed) return lease.missed;
    return null;
  }

  private asked(lease: ActuationLease): Profile {
    return this.baseline.has(lease) ? "baseline" : "lifted";
  }

  /** Baseline when any energized lease asks for it. */
  private wantedProfile(): Profile {
    return [...this.energized].some((lease) => this.asked(lease) === "baseline") ? "baseline" : "lifted";
  }

  /** One pass toward the wanted state; returns the error of a failed ENABLE
   *  or an unacknowledged DISABLE. A repeated ENABLE is harmless, so anything
   *  short of an acknowledged one is sent again. The profile is chosen here:
   *  drivers that are on stay on the one they have. */
  private async reconcile(): Promise<unknown> {
    const c = this.device;
    if (!c) return null;
    let error: unknown = null;
    const due = () => this.device === c && this.wanted() && c.connected && !this.on;
    if (due() && (await this.enableAllowed()) && due()) {
      const profile = this.wantedProfile();
      try {
        await bounded(c.enable(profile), this.replyTimeoutMs)
          .finally(() => { this.lastSwitch = performance.now(); });
        this.on = this.device === c;
        this.onProfile = profile;
      } catch (e) {
        error = e;
      }
    }
    if (this.device === c && !this.wanted() && (this.on || c.enabled) && c.connected
        && !(await this.disarm(c)))
      return new Error("Mirror output did not disable");
    return error;
  }

  /** Waits out ENABLE_INTERVAL_MS since the last ENABLE or disarm; false when `cutWait` ended
   *  the wait: whoever cut it has queued a pass that goes on from there. */
  private async enableAllowed(): Promise<boolean> {
    if (this.lastSwitch + ENABLE_INTERVAL_MS <= performance.now()) return true;
    const { signal } = this.waiting = new AbortController();
    this.onEnabling?.();
    // A timer may fire a little early.
    for (let rest; !signal.aborted && (rest = this.lastSwitch + ENABLE_INTERVAL_MS - performance.now()) > 0; )
      await sleep(Math.ceil(rest), undefined, { signal }).catch(() => {});
    this.waiting = null;
    this.onEnabling?.();
    return !signal.aborted;
  }

  /** What takes the drivers off waits for no ENABLE. */
  private cutWait(): void {
    if (!this.wanted() || !this.device) this.waiting?.abort();
  }

  /** DISABLE with one retry, each attempt bounded. */
  private async disarm(c: Actuator): Promise<boolean> {
    let last: unknown = null;
    this.on = false;
    for (let attempt = 0; attempt < DISABLE_ATTEMPTS; attempt++) {
      try {
        await bounded(c.disable(), this.replyTimeoutMs);
        return true;
      } catch (e) {
        last = e;
      } finally {
        this.lastSwitch = performance.now();
      }
    }
    report("controller", `Mirror disable failed: ${errorMessage(last)}`);
    return false;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }
}

function bounded(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no reply within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
