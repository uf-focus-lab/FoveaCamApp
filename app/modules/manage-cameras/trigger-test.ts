// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The trigger self-test of one camera, what its failures mean, and why a fovea pair is not linked.
// spec: docs/spec/application/app-workflows.md

import { firstErrorLine } from "@lib/trigger-sync";
import type { TriggerTestResult, TriggerTestVerdict } from "./contract";

const FRAME_POLL_MS = 50;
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
 *  ≥1 s, scaled so a long exposure (≥~900 ms) can still deliver in time. */
export async function awaitTriggeredFrame(frames: FrameCount, exposureUs: number, fire: () => unknown): Promise<"ok" | "fail" | "unavailable"> {
  const baseline = await settledBaseline(frames);
  if (baseline === null) return "unavailable";
  await fire();
  const deadline = Date.now() + Math.max(1000, (exposureUs / 1000) * 2 + 500);
  while (Date.now() < deadline) {
    const cur = frames();
    if (cur !== null && cur > baseline) return "ok";
    await pause();
  }
  return "fail";
}

export interface TriggerLegs {
  serial: string;
  exposureUs: number;
  frames: FrameCount;
  software: { enable(): Promise<unknown>; fire(): unknown };
  /** One real MCU pulse on camera Line3 while both mirrors hold; null without them. */
  hardware: { enable(): Promise<unknown>; fire(pulseUs: number): unknown } | null;
  freeRun(): Promise<void>;
  report(text: string, level: "warning" | "error"): void;
}

/** Self-test one camera — software leg always, hardware leg iff there is one.
 *  Restores free-run COMPLETELY after each leg, even on throw. */
export async function testTriggerLegs({ serial, exposureUs, frames, software, hardware, freeRun, report }: TriggerLegs): Promise<TriggerTestVerdict> {
  /** A camera stuck in trigger mode is the frozen-preview failure class:
   *  retry the disable once, then report at ERROR naming the consequence. */
  async function restoreFreeRun(): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await freeRun();
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    report(
      `${serial} may be stuck in trigger mode — preview frozen; ` +
        `reset the camera or power-cycle (${firstErrorLine(lastErr, 120)})`,
      "error",
    );
  }
  async function leg(name: string, enable: () => Promise<unknown>, fire: () => unknown) {
    try {
      await enable();
      return await awaitTriggeredFrame(frames, exposureUs, fire);
    } catch (err) {
      report(`${serial} ${name} leg: ${err instanceof Error ? err.message : err}`, "warning");
      return "fail";
    } finally {
      await restoreFreeRun();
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
    verdict.hw = await leg("hardware", hardware.enable, () => hardware.fire(pulseUs));
  }
  return verdict;
}

/** The failing sides with what each means, or null. */
export function triggerFailures(r: Pick<TriggerTestResult, "L" | "R" | "C">): string | null {
  const interpret = (v: TriggerTestVerdict): string | null =>
    v.sw === "fail"
      ? "camera/stream path (software trigger produced no frame)"
      : v.hw === "fail"
        ? "trigger wiring (software ok, hardware pulse produced no frame)"
        : null;
  const parts: string[] = [];
  for (const side of ["L", "R", "C"] as const) {
    const v = r[side];
    const msg = v ? interpret(v) : null;
    if (msg) parts.push(`${side}: ${msg}`);
  }
  return parts.length ? `Trigger self-test — ${parts.join("; ")}.` : null;
}
