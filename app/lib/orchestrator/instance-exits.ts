// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// How app instances ended, counted by MAIN across launches.
// spec: docs/spec/application/windows.md#exit-history

import type { StepOutcome, TeardownCause, TeardownStep } from "./instance-messages.js";

export const EXIT_OUTCOMES = {
  acked: "The app closed as it should: mirrors disarmed, cameras closed.",
  "mirrors-not-disarmed": "The controller did not confirm that the mirrors were switched off.",
  "cameras-not-released": "A camera did not close in time.",
  "reap-deadline": "The app took too long to close and was ended.",
  "cold-exit": "The app stopped itself after an error or when told to by the system, before it could confirm that the mirrors were off.",
  "died-in-teardown": "The app ended while it was closing.",
  died: "The app crashed or was killed: nothing was closed in order.",
} as const;
export type ExitOutcome = keyof typeof EXIT_OUTCOMES;

export type ExitStep = { step: TeardownStep; outcome: StepOutcome; ms: number; detail?: string };

export type InstanceExit = {
  at: string;
  instance: string;
  app: string;
  outcome: ExitOutcome;
  code: number | null;
  /** Null when no teardown began. */
  cause: TeardownCause | null;
  steps: ExitStep[];
  /** The step that was running when the process ended. */
  during?: TeardownStep;
  /** Whether the janitor confirmed the hardware disarmed; absent until it ends. */
  swept?: boolean;
  /** From MAIN's request or the teardown's start to the exit. */
  ms?: number;
};

export type InstanceExits = {
  /** Where an unreadable count file was moved before this count began. */
  setAside?: string;
  since: string;
  acked: number;
  unacked: number;
  outcomes: Partial<Record<ExitOutcome, number>>;
  /** Oldest first. */
  recent: InstanceExit[];
};
