// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The one action that moves the procedure on, for the window's primary slot.
// spec: docs/spec/application/mirror-dynamics.md#primary-slot
import type { RecordsSlot } from "./records";
import type { StepId, StepState } from "./procedure";

export type PrimaryAction = "start" | "rearm" | "next" | "retry" | "save" | "done";

export interface SlotInputs {
  running: boolean;
  /** The controller cut the mirrors, and its output is still off. */
  cutUnarmed: boolean;
  step: StepId | null;
  state: StepState | null;
  busy: boolean;
  /** Verify flew other choices than those made now. */
  stale: boolean;
  records: Pick<RecordsSlot, "slot" | "canSave" | "blocker">;
}

export function primaryAction({ running, cutUnarmed, step, state, busy, stale, records }: SlotInputs): PrimaryAction {
  if (!running) return unsaved(records) ? "save" : cutUnarmed ? "rearm" : "start";
  const undecided = records.slot === "save" && !!records.blocker?.decide;
  if (!busy && (state === "failed" || stale && !undecided)) return "retry";
  if (step !== "verify") return "next";
  return records.slot === "save" ? "save" : records.slot === "stand" ? "done" : "next";
}

/** After a run whose records wait for Save, how to begin again: it stands in the place of Retry. */
export function secondaryAction({ running, cutUnarmed, records }: Pick<SlotInputs, "running" | "cutUnarmed" | "records">): "start" | "rearm" | null {
  return running || !unsaved(records) ? null : cutUnarmed ? "rearm" : "start";
}

/** A verified set that nothing keeps from the controller but the press. */
const unsaved = ({ slot, canSave }: SlotInputs["records"]) => slot === "save" && canSave;
