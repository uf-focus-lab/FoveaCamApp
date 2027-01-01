// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// PURE exit history→rows for the Log tab: one entry per outcome, with the step
// that failed in its newest exit.
// spec: docs/spec/application/windows.md#exit-history

import { EXIT_OUTCOMES, type ExitOutcome, type InstanceExit, type InstanceExits } from "@lib/orchestrator/instance-exits";
import { SAFE_OUTCOMES } from "@lib/orchestrator/instance-messages";

export type ExitRow = { outcome: ExitOutcome; count: number; failed: string; title: string };

/** The steps that kept an exit from being clean, the unfinished one last. */
export function failedSteps(exit: InstanceExit): string {
  return [
    ...exit.steps.filter(({ outcome }) => !SAFE_OUTCOMES.has(outcome)).map(({ step, outcome }) => `${step} ${outcome}`),
    ...(exit.during ? [`${exit.during} unfinished`] : []),
    ...(exit.swept === false ? ["sweep failed"] : []),
  ].join(", ");
}

/** The confirmed exits, and the others by cause, the most frequent first: `unacked` is their sum. */
export function exitGroups(exits: InstanceExits): { acked: ExitRow; unacked: number; causes: ExitRow[] } {
  const [acked, ...causes] = exitRows(exits);
  return { acked: acked!, unacked: causes.reduce((sum, { count }) => sum + count, 0), causes };
}

/** Un-acked exits since the Log was last read; a history that was set aside counts from zero. */
export const newExits = (unacked: number, seen: number): number => (unacked < seen ? unacked : unacked - seen);

/** Acked first, then the most frequent. */
export function exitRows(exits: InstanceExits): ExitRow[] {
  return (Object.keys(EXIT_OUTCOMES) as ExitOutcome[])
    .map((outcome) => {
      const newest = exits.recent.findLast((exit) => exit.outcome === outcome);
      return {
        outcome,
        count: exits.outcomes[outcome] ?? 0,
        failed: newest ? failedSteps(newest) || (outcome === "acked" ? "" : newest.steps.length ? "no failed step recorded" : "no teardown ran") : "",
        title: [EXIT_OUTCOMES[outcome],
          ...(newest ? [`Last: ${newest.app}, ${new Date(newest.at).toLocaleString()}`] : [])].join("\n"),
      };
    })
    .filter(({ outcome, count }) => count > 0 || outcome === "acked")
    .sort((a, b) => Number(b.outcome === "acked") - Number(a.outcome === "acked") || b.count - a.count);
}
