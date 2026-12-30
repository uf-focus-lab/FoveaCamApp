// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The trigger self-test of one camera, what its failures mean, and why a fovea pair is not linked.
// spec: docs/spec/application/app-workflows.md

import type { ExposureRecord } from "core/Motion";
import { firstErrorLine } from "@lib/trigger-sync";
import { StrobeLinesError } from "@orchestrator/camera-trigger";
import { hostNowNs } from "@orchestrator/time-align";
import type { TriggerTestResult, TriggerTestVerdict } from "./contract";

const FRAME_POLL_MS = 50;
/** The one pulse opens this far ahead: nothing repeats it when the planner has to wait first. */
const PULSE_LEAD_NS = 50_000_000n;
const BASELINE_STABLE_MS = 200;
const BASELINE_WAIT_MS = 500;
const pause = () => new Promise((r) => setTimeout(r, FRAME_POLL_MS));

/** Why the pair link is BLOCKED despite fovea roles being claimed — the
 *  duplicate-role case must be actionable in the UI, not a silent
 *  panel-vanish. Null = linked or simply unclaimed. */
export function pairBlockReason(roles: readonly (string | undefined)[]): string | null {
  const claims = (role: string) => roles.filter((r) => r === role).length;
  if (claims("L") > 1) return "Two cameras claim Fovea Left — resolve Roles to link the pair.";
  if (claims("R") > 1) return "Two cameras claim Fovea Right — resolve Roles to link the pair.";
  return null;
}

/** Frames the camera produced so far; null while nothing counts them. */
type FrameCount = () => number | null;

/** Post-flip baseline: frames exposed BEFORE the trigger flip can still be
 *  in readout/transfer/convert and land after it — crediting a dead trigger
 *  line with "ok". Wait for the counter to hold still ~200 ms (bounded
 *  ~500 ms total) before trusting it. */
async function settledBaseline(frames: FrameCount): Promise<number | null> {
  const deadline = Date.now() + BASELINE_WAIT_MS;
  let last = frames();
  if (last === null) return null;
  let heldSince = Date.now();
  while (Date.now() < deadline) {
    await pause();
    const cur = frames();
    if (cur === null) return null;
    if (cur !== last) {
      last = cur;
      heldSince = Date.now();
    } else if (Date.now() - heldSince >= BASELINE_STABLE_MS) break;
  }
  return last;
}

/** Settle the baseline, fire, then wait for one NEW producer frame —
 *  ≥1 s, scaled so a long exposure (≥~900 ms) can still deliver in time,
 *  or until the trigger is known to be `dropped`. */
export async function awaitTriggeredFrame(frames: FrameCount, exposureUs: number, fire: () => unknown, dropped = () => false): Promise<"ok" | "fail" | "unavailable"> {
  const baseline = await settledBaseline(frames);
  if (baseline === null) return "unavailable";
  await fire();
  const deadline = Date.now() + Math.max(1000, (exposureUs / 1000) * 2 + 500);
  while (Date.now() < deadline) {
    const cur = frames();
    if (cur !== null && cur > baseline) return "ok";
    if (dropped()) return "fail";
    await pause();
  }
  return "fail";
}

/** What became of the pulse: `triggerNs` is null unless the controller fired it. */
export type PulseRecord = Pick<ExposureRecord, "status" | "triggerNs">;

export interface TriggerLegs {
  serial: string;
  exposureUs: number;
  frames: FrameCount;
  software: { enable(): Promise<unknown>; fire(): unknown };
  /** One real MCU pulse on camera Line3 while both mirrors hold, and its record; null without them. */
  hardware: { enable(): Promise<unknown>; fire(pulse: { pulseUs: number; atNs: bigint }, told: (record: PulseRecord) => void): unknown } | null;
  freeRun(): Promise<void>;
  report(text: string, level: "warning" | "error"): void;
}

/** Self-test one camera — software leg always, hardware leg iff there is one.
 *  Restores free-run COMPLETELY after each leg, even on throw. */
export async function testTriggerLegs({ serial, exposureUs, frames, software, hardware, freeRun, report }: TriggerLegs): Promise<TriggerTestVerdict> {
  async function leg(name: string, enable: () => Promise<unknown>, fire: () => unknown, dropped?: () => boolean) {
    try {
      await enable();
      return await awaitTriggeredFrame(frames, exposureUs, fire, dropped);
    } catch (err) {
      report(`${serial} ${name} leg: ${err instanceof Error ? err.message : err}`, "warning");
      return "fail";
    } finally {
      // A camera stuck in trigger mode is the frozen-preview failure class: name the consequence.
      await freeRun().catch(err => report(err instanceof StrobeLinesError ? `${serial}: ${firstErrorLine(err, 120)}`
        : `${serial} may be stuck in trigger mode — preview frozen; ` +
          `reset the camera or power-cycle (${firstErrorLine(err, 120)})`, "error"));
    }
  }
  const verdict: TriggerTestVerdict = { sw: "skipped", hw: "no-controller" };
  // Camera → convert-pipe path, no wiring involved.
  verdict.sw = await leg("software", software.enable, software.fire);
  // A dead probe means neither leg can observe frames — same verdict.
  if (verdict.sw === "unavailable") verdict.hw = "unavailable";
  else if (hardware) {
    // Cover the exposure with a 5 ms floor for a clean rising edge.
    const pulseUs = Math.round(Math.max(exposureUs, 5000));
    let asked = false, record = null as PulseRecord | null;
    verdict.hw = await leg("hardware", hardware.enable, () => {
      hardware.fire({ pulseUs, atNs: hostNowNs() + PULSE_LEAD_NS }, told => { record = told; });
      asked = true;
    }, () => record?.triggerNs === null);
    if (verdict.hw === "fail" && (record?.triggerNs ?? null) === null) {
      verdict.hw = asked && !record ? "no-record" : "not-fired";
      if (asked) report(`${serial} hardware leg: ${record ? `no pulse (${record.status})` : "no record of the pulse"}`, "warning");
    }
  }
  return verdict;
}

/** The failing sides with what each means, or null. */
export function triggerFailures(r: Pick<TriggerTestResult, "L" | "R">): string | null {
  const interpret = (v: TriggerTestVerdict): string | null =>
    v.sw === "fail"
      ? "camera/stream path (software trigger produced no frame)"
      : v.hw === "fail"
        ? "trigger wiring (software ok, hardware pulse produced no frame)"
        : null;
  const parts: string[] = [];
  for (const side of ["L", "R"] as const) {
    const msg = interpret(r[side]);
    if (msg) parts.push(`${side}: ${msg}`);
  }
  return parts.length ? `Trigger self-test — ${parts.join("; ")}.` : null;
}
