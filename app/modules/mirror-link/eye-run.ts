// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What one eye of a running scan flies, and what follows from it: a replan refused
// late, the settings a frame is labelled with, the phase of a new rate, a silent camera.
// spec: docs/spec/application/mirror-link.md

import type { ScanPhase } from "core/Motion";
import type { Point2d } from "core/Geometry";
import type { TriggeredTiming } from "@lib/camera-timing";
import { same } from "@orchestrator/persist-keys";
import { usToNs } from "@lib/util/time";
import type { AppliedScan, EyeScanPlan } from "./scan-program";

/** Earliest a new repeating exposure opens after it is requested. */
export const EXPOSE_LEAD_NS = 10_000_000n;
/** This many periods in a row without an OK exposure, none of them during an
 *  edit, warn once per run: at 50 Hz, longer than the 150 ms the motion stream
 *  rides out on its own, so only a missing trigger or strobe lasts. */
export const NO_OK_PERIODS = 10;

/** One accepted scan of an eye. */
export type Flown = {
  plan: EyeScanPlan;
  /** The scan as the planner drew it: frame period, sweeps, windows. */
  applied: AppliedScan;
  center: Point2d;
  /** The phase reference, before the plan's phase and the optical lock. */
  referenceNs: bigint;
  anchorNs: bigint;
  /** Flown on the turns of an earlier path, until the edit settles. */
  keptTurns: boolean;
  /** The state's revision whose settings the plan is of. */
  stateRevision: number;
};

export type EyeRun = Flown & {
  timing: TriggeredTiming;
  /** The eye's repeating exposure requests, one per window. */
  requests: number[];
  /** First open of the current requests. */
  settledAtNs: bigint;
  /** The requests replaced others, whose exposures may arrive until theirs do. */
  replacing: boolean;
  /** Trigger time of the current requests' last good exposure. */
  lastOkTriggerNs: bigint;
  /** The accepted scan before the last replan, restored when the planner refuses the replan. */
  previous: Flown | null;
  /** The edit the planner refused last, not sent again until it changes;
   *  one refused on kept turns still gets its own when it settles. */
  refused: { edit: string; keptTurns: boolean } | null;
  revision: number;
  startedAtNs: bigint;
};

type Edit = Pick<Flown, "plan" | "center">;
const editOf = ({ plan, center }: Edit) => JSON.stringify([plan.profile, center]);
export const pathOf = (plan: EyeScanPlan, center: Point2d) => JSON.stringify([plan.shape, plan.fastest, center]);

export const isRefused = ({ refused }: Pick<EyeRun, "refused">, plan: EyeScanPlan, center: Point2d, editing: boolean) =>
  refused !== null && refused.edit === editOf({ plan, center }) && (editing || !refused.keptTurns);

export const flownOf = ({ plan, applied, center, referenceNs, anchorNs, keptTurns, stateRevision }: Flown): Flown =>
  ({ plan, applied, center, referenceNs, anchorNs, keptTurns, stateRevision });

/** What changes in `eye` once the planner refused `late`, flown after `previous`:
 *  back to `previous`, unless a newer replan flies already. That one, refused
 *  too, falls back to the same scan. */
export function stepBack(eye: Pick<EyeRun, "plan" | "previous">, late: Edit & Pick<Flown, "keptTurns">, previous: Flown): Partial<EyeRun> {
  if (eye.plan !== late.plan) return eye.previous ? { previous } : {};
  return { ...previous, refused: { edit: editOf(late), keptTurns: late.keptTurns } };
}

/** When a whole pass has been exposed since the eye's requests and each of `sinceNs`. */
export function firstPassNs(eye: Pick<EyeRun, "settledAtNs" | "applied">, ...sinceNs: bigint[]): bigint {
  return sinceNs.reduce((a, b) => (b > a ? b : a), eye.settledAtNs) + usToNs(eye.applied.periodUs + Math.max(...eye.applied.windows.map(w => w.pulseUs)));
}

/** Whether the eye flies something other than `plan` around `center`. */
export const fliesOther = (eye: Edit, plan: EyeScanPlan, center: Point2d) =>
  !same(plan.profile, eye.plan.profile) || pathOf(plan, center) !== pathOf(eye.plan, eye.center);

/** The verge and shift the eyes stand on: what the running loop reached, else what is set.
 *  A scan's settings state it. */
export const flownVergence = <T>({ engaged, set, reached }: { engaged: boolean; set: T; reached: T }): T => engaged ? reached : set;

/** After an edit: the revision asked for, or the one last flown when the planner
 *  refused it; null while the edit is still to be flown. */
export function revisionInForce(t: { edited: boolean; refused: boolean; flown: number; asked: number }): number | null {
  if (!t.edited) return t.asked;
  return t.refused ? t.flown : null;
}

/** A new period carries on from the phase the scan is at, or joins the
 *  other eye's when that already runs at it. */
export function phaseOf(plan: EyeScanPlan, eye: Pick<Flown, "plan" | "referenceNs">, other: Pick<Flown, "plan" | "referenceNs">): { referenceNs: bigint; carryPhase?: ScanPhase["carryPhase"] } {
  if (plan.periodUs === eye.plan.periodUs) return { referenceNs: eye.referenceNs };
  if (plan.periodUs === other.plan.periodUs) return { referenceNs: other.referenceNs };
  return { referenceNs: eye.referenceNs, carryPhase: { fromUs: eye.plan.periodUs, toUs: plan.periodUs } };
}

/** No OK exposure for {@link NO_OK_PERIODS} periods since `seenNs`, the eye's
 *  last one or its first record, or since the last edit. */
export function isSilent(seenNs: bigint | undefined, settledNs: bigint, nowNs: bigint, periodUs: number): boolean {
  const since = seenNs !== undefined && seenNs < settledNs ? settledNs : seenNs;
  return since !== undefined && nowNs - since > usToNs(NO_OK_PERIODS * periodUs) + EXPOSE_LEAD_NS;
}
