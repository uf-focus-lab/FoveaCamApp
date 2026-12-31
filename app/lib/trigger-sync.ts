// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// PURE decisions shared by the disparity-scope and manual-control trigger-sync
// capture modes (spec docs/spec/application/disparity-scope.md §trigger-sync and
// docs/spec/application/manual-control.md §trigger-sync): engage-precondition reasons, the
// achieved-rate maturity window, the curated engage-failure line, and the
// engage/disengage op chain. Vue/DOM-free so the sessions' gates unit-test
// without a session (trigger-sync-core.test.ts).
// The pair window and engaged staleness scale live in disparity-scope's own trigger-sync.ts.

import type { PairTriggerBudget } from "@lib/camera-config";
import type { CameraName } from "core/Controller";
import { usToNs } from "@lib/util/time";

/** Camera lines selected for a capture. */
export type FrameCameras = CameraName[];

/** The fovea pair — what both trigger-sync engage sites trigger today. The V0.1
 *  board cables the center camera too (`CAM_C`), but adding C to a session's
 *  mask also needs that session to put C into trigger mode and pace on its
 *  exposure; that is a per-session product decision, not a wiring limit. */
export const PAIR_CAMERAS: readonly ["L", "R"] = ["L", "R"];

/** Pair capture settings using the firmware wire units. */
export function frameRequestFromBudget(
  budget: PairTriggerBudget,
  settleUs: number,
  cameras: Readonly<FrameCameras> = PAIR_CAMERAS,
) {
  return {
    cameras: [...cameras],
    pulseUs: budget.pulseUs,
    settleUs,
    minIntervalMs: budget.minIntervalMs,
    postExposureMs: budget.postExposureMs,
  };
}

/** Everything engagement waits on, snapshot-shaped for the retry tick. */
export interface TriggerPreconditions {
  tripleLeased: boolean;
  controller: { connected: boolean; enabled: boolean } | null;
  poseReady: boolean;
}

/** The `trigger_blocked` reason engagement is waiting on, or null = go.
 *  Checked most-fundamental first so the surfaced reason names the actual
 *  missing piece, not a downstream symptom. */
export function triggerBlockReason(p: TriggerPreconditions): string | null {
  if (!p.tripleLeased) return "no camera triple leased";
  if (!p.controller?.connected) return "no controller connected";
  if (!p.controller.enabled) return "mirror output is disabled";
  if (!p.poseReady) return "mirror pose input is not ready";
  return null;
}

const BLOCK_TEXT: Record<string, string> = {
  "no camera triple leased": "no cameras",
  "no controller connected": "no controller",
  "mirror output is disabled": "output off",
  "mirror pose input is not ready": "no mirror pose",
  "Exposure Auto is on": "auto exposure",
  "Left and Right exposures differ": "L ≠ R exposure",
};
const EXPOSURE_AUTO = "Exposure Auto is on", EXPOSURE_DIFFERS = "Left and Right exposures differ";
export const waitsForExposure = (reason: string | null) => reason === EXPOSURE_AUTO || reason === EXPOSURE_DIFFERS;
/** What the status row says while engagement waits: the reason in a few words, whole in the tooltip. */
export function triggerWaiting(reason: string | null): { text: string; tone: string; title: string } {
  const text = reason === null ? "waiting" : BLOCK_TEXT[reason] ?? reason.split(/ ?[:(]/, 1)[0]!.replace("hardware ", "");
  return { text, tone: "warn", title: `Free-run, waiting to engage${reason === null ? "" : ` · ${reason}`}` };
}

type EyeExposure = { us: number; auto: boolean };
/** The controller calls a frame short of its pulse from 250 µs on; the rest is for the strobe's jitter. */
export const PAIR_PULSE_TOLERANCE_US = 200;
/** Why one pulse cannot time both foveas, or null when it can. */
export function pairExposureReason(L: EyeExposure, R: EyeExposure): string | null {
  if (L.auto || R.auto) return EXPOSURE_AUTO;
  return Math.abs(L.us - R.us) > PAIR_PULSE_TOLERANCE_US ? EXPOSURE_DIFFERS : null;
}

/** Live trigger-sync readout while ENGAGED (spec §trigger-sync): achieved exposure
 *  rate, the derived pulse width, and cumulative scheduler outcome counters
 *  for this engagement (counters update at the publish throttle).
 *
 *  MUST stay a `type` alias, NOT an `interface`: it rides a `defineContract`
 *  telemetry slot whose values are constrained to `Serializable` (an index-
 *  signature type). An object-literal `type` alias satisfies that constraint;
 *  an `interface` has no implicit index signature and would degrade the whole
 *  contract's inferred store types to `Serializable`. */
export type TriggerTelemetry = {
  /** Achieved exposure rate, computed over ≥1 s maturity windows and HELD between
   *  rolls (a per-publish 33 ms window would quantize the rate to 0 or ~30);
   *  null until the first window matures after (re-)engage. */
  hz: number | null;
  pulseMs: number;
  frames: number;
  rejects: number;
  timeouts: number;
};

/** Achieved-exposure-rate window. The session samples at its 33 ms telemetry
 *  throttle, but a per-publish window that short quantizes hz to 0 or ~30 —
 *  so the window only ROLLS once it spans ≥ `minWindowMs`; between rolls the
 *  last computed rate is republished, and it reads null until the first
 *  window matures (and again after a `reset`). */
export class TriggerRateWindow {
  private exposures = 0;
  private startedAt: number | null = null;
  private lastHz: number | null = null;

  constructor(private readonly minWindowMs = 1000) {}

  /** New engagement: drop the held rate, start a fresh maturity window. */
  reset(now: number): void {
    this.exposures = 0;
    this.startedAt = now;
    this.lastHz = null;
  }

  onExposure(): void {
    this.exposures++;
  }

  /** The rate to publish NOW — rolls the window iff it has matured. */
  sample(now: number): number | null {
    if (this.startedAt === null) {
      this.startedAt = now;
      return this.lastHz;
    }
    const windowMs = now - this.startedAt;
    if (windowMs >= this.minWindowMs) {
      this.lastHz = (this.exposures * 1000) / windowMs;
      this.exposures = 0;
      this.startedAt = now;
    }
    return this.lastHz;
  }
}

/** The error's first line, trimmed and clipped to `maxLen` — the shape both the
 *  status line and the diagnostic reject/timeout spans want (the raw multi-line
 *  Error.message is unusable in either). */
export function firstErrorLine(error: unknown, maxLen: number): string {
  const message = error instanceof Error ? error.message : String(error);
  const firstLine = message.split("\n", 1)[0]!.trim() || "unknown error";
  return firstLine.length > maxLen
    ? `${firstLine.slice(0, maxLen - 1)}…`
    : firstLine;
}

/** Curated `trigger_blocked` line for a hardware-trigger enable failure: a
 *  stable prefix + the error's first line, truncated — the raw multi-line
 *  Error.message verbatim broke the status voice. */
export function engageFailureReason(error: unknown, maxLen = 80): string {
  return `engage failed: ${firstErrorLine(error, maxLen)}`;
}

/** First-N per kind per engage, then every-Kth. */
export const TRIGGER_SPAN_FIRST_N = 40;
export const TRIGGER_SPAN_EVERY_K = 25;

/** Bounds how many trigger outcome spans reach the 200-entry diagnostics ring
 *  so the interesting engage window isn't flooded out: the first
 *  {@link TRIGGER_SPAN_FIRST_N} events of each kind, then every
 *  {@link TRIGGER_SPAN_EVERY_K}th. An event whose `reason` differs from the
 *  previous one of its kind ALWAYS logs — a new failure reason is never
 *  sampled away. `reset` per engage. Pure (trigger-sync-core.test.ts). */
export class TriggerSpanSampler {
  private readonly counts = new Map<string, number>();
  private readonly lastReason = new Map<string, string>();

  reset(): void {
    this.counts.clear();
    this.lastReason.clear();
  }

  /** Log this event of `kind`? `reason` (reject/timeout only) drives the
   *  distinct-reason bypass; omit it for reasonless kinds (exposure). */
  shouldLog(kind: string, reason?: string): boolean {
    const n = (this.counts.get(kind) ?? 0) + 1;
    this.counts.set(kind, n);
    const distinct = reason !== undefined && this.lastReason.get(kind) !== reason;
    if (reason !== undefined) this.lastReason.set(kind, reason);
    return (
      distinct || n <= TRIGGER_SPAN_FIRST_N || n % TRIGGER_SPAN_EVERY_K === 0
    );
  }
}

/** Earliest a new repeating exposure opens after it is requested. */
export const EXPOSE_LEAD_NS = 10_000_000n;
/** This many periods in a row without an OK exposure, none of them during an
 *  edit, blame the cabling: at 50 Hz, longer than the 150 ms the motion stream
 *  rides out on its own, so only a missing trigger or strobe lasts. */
export const NO_OK_PERIODS = 10;

/** No OK exposure for {@link NO_OK_PERIODS} periods since `seenNs`, the eye's
 *  last one or its first record, or since the last edit. */
export function isSilent(seenNs: bigint | undefined, settledNs: bigint, nowNs: bigint, periodUs: number): boolean {
  const since = seenNs !== undefined && seenNs < settledNs ? settledNs : seenNs;
  return since !== undefined && nowNs - since > usToNs(NO_OK_PERIODS * periodUs) + EXPOSE_LEAD_NS;
}

/** Consecutive identical-reason exposure failures (reject/timeout) before the
 *  passive fault gate trips: long enough to never trip on a transient reject,
 *  short enough to restore free-run before the frozen feed reads as a hang. */
export const TRIGGER_FAULT_STREAK = 10;

/** PASSIVE hardware-trigger fault gate (spec disparity-scope §trigger-sync):
 *  a run of {@link TRIGGER_FAULT_STREAK} identical-reason failures with ZERO
 *  exposures in between means the MCU pulse never reaches the cameras. Any
 *  exposure clears the streak (frames ARE flowing); a reason change restarts it
 *  (a different failure is not the same fault). `trip` returns the fault
 *  reason exactly ONCE per streak so the session fires (report + disengage)
 *  once and does not flap. Pure (trigger-sync-core.test.ts). */
export class TriggerFaultDetector {
  private streak = 0;
  private key: string | null = null;
  private tripped = false;

  constructor(private readonly threshold = TRIGGER_FAULT_STREAK) {}

  /** New engage — drop any streak. */
  reset(): void {
    this.streak = 0;
    this.key = null;
    this.tripped = false;
  }

  /** An exposure completed: frames flow, no fault. */
  onExposure(): void {
    this.streak = 0;
    this.key = null;
    this.tripped = false;
  }

  /** A reject/timeout carrying `reason`; `silent`: also long since a good exposure
   *  ({@link isSilent}), without which the streak goes on but does not trip. Returns the reason the FIRST time the
   *  streak reaches the threshold, else null (including every failure past the
   *  trip — the session acts once). */
  onFailure(reason: string, silent = true): string | null {
    if (reason !== this.key) {
      this.key = reason;
      this.streak = 1;
      this.tripped = false;
    } else {
      this.streak++;
    }
    if (!this.tripped && this.streak >= this.threshold && silent) {
      this.tripped = true;
      return reason;
    }
    return null;
  }
}

/** The ERROR-tray line for a tripped {@link TriggerFaultDetector} (spec
 *  §trigger-sync fault gate): names the firmware reason and the check, lowercase
 *  curated voice. The compact `trigger_blocked` reason ({@link triggerFaultBlocked})
 *  carries the short form; this carries the detail. */
export function triggerFaultMessage(reason: string): string {
  return (
    `hardware trigger fault: every capture failed ("${reason}") — ` +
    `no camera exposures; check trigger wiring. Restoring free-run.`
  );
}

/** The compact `trigger_blocked` reason for a tripped fault gate (the tray
 *  error carries the detail). */
export function triggerFaultBlocked(reason: string): string {
  return `hardware trigger fault ("${reason}") — check wiring`;
}

/** FIFO op chain serializing engage/disengage: their lease trigger
 *  reconfigures must never interleave (a fast OFF→ON otherwise re-enables
 *  against in-flight disables and can leave one camera untriggered while the
 *  session reports engaged). An op failure reports via `onError` and never
 *  wedges the chain; each queued op awaits every earlier one. */
export function createTriggerOpChain(
  onError: (error: unknown) => void = () => {},
): (op: () => Promise<void>) => Promise<void> {
  let chain: Promise<void> = Promise.resolve();
  return (op) => {
    chain = chain.then(op).catch(onError);
    return chain;
  };
}
