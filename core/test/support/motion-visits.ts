// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Visit timing checks shared by the fake-controller and simulator tests:
// code-clock alignment with deadlines, per-camera pulses, per-camera
// readout, and a tour kept through a follow refused at its splice.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import type { ExposureRecord, MotionFault, open } from "core/Motion";
import { sleep, waitUntil } from "./sim.ts";

export interface VisitEnv {
  motion: ReturnType<typeof open>;
  exposures: ExposureRecord[];
  faults: MotionFault[];
  /** The controller's true clock at a host time, when known. */
  controllerUs?: (hostNs: bigint) => number;
  /** Fixes the strobe width of L and R (simulator). */
  strobe?: (left: number, right: number) => Promise<void>;
  /** Records a fake controller fired late itself (its JS loop, not the plan). */
  firedLate?: () => Promise<(r: ExposureRecord) => boolean>;
}

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? Number(x) : x));
// Ok, or Late or Short where a fake controller fired the trigger late itself.
async function okOrFiredLate(env: VisitEnv) {
  const late = (await env.firedLate?.()) ?? (() => false);
  return (r: ExposureRecord) => r.status === "Ok" || ((r.status === "Late" || r.status === "Short") && late(r));
}

const opens = (rs: ExposureRecord[]) => rs.map((r) => Number(r.plannedOpenUs)).sort((a, b) => a - b);

async function tour(env: VisitEnv, list: Parameters<VisitEnv["motion"]["visits"]>[0], ms: number) {
  const from = env.exposures.length;
  await env.motion.visits(list, { repeat: true });
  await sleep(ms);
  // Records of the first 100 ms may belong to the previous program.
  const settled = env.exposures.slice(from).filter((r) => r.origin === "visit");
  return settled.slice(Math.min(4, settled.length));
}

/** Windows on a code clock; a visit past its deadline is skipped and counted. */
export async function codeClock(env: VisitEnv): Promise<string> {
  const PERIOD = 10_000, LINE = 7_000;
  const anchorNs = steadyNowNs() + 3_456_000n;
  const skippedBefore = env.motion.probe().skipped;
  const records = await tour(
    env,
    [
      {
        id: 0,
        target: { volts: { x: 15, y: 0 } },
        shape: { kind: "ring", periodUs: PERIOD, ampRad: 0.2 },
        phaseAnchorNs: anchorNs,
        codePeriodUs: PERIOD,
        settleUs: 500,
        dwellUs: 3000,
      },
      { id: 1, target: { volts: { x: -15, y: 5 } }, settleUs: 500, dwellUs: 2000 },
      {
        id: 2,
        target: { volts: { x: 0, y: -15 } },
        shape: { kind: "line", ampRad: 0.2, sweepUs: 6000, turnUs: 1000 },
        codePeriodUs: LINE,
        codeAnchorNs: anchorNs,
        deadlineUs: 1500,
        settleUs: 500,
        dwellUs: 3000,
      },
    ],
    1500,
  );
  const ring = records.filter((r) => r.visitId === 0 && r.status !== "Skipped");
  const line = records.filter((r) => r.visitId === 2 && r.status !== "Skipped");
  const skipped = records.filter((r) => r.status === "Skipped");
  assert(ring.length > 10 && line.length > 0 && skipped.length > 0, `ring ${ring.length}, line ${line.length}, skipped ${skipped.length}`);
  const ok = await okOrFiredLate(env);
  assert(ring.every(ok) && line.every(ok), json(records.map((r) => r.status)));
  assert(skipped.every((r) => r.visitId === 2 && r.reason === "deadline" && r.triggerNs === null && r.id === 0));
  for (const [rs, period] of [[ring, PERIOD], [line, LINE]] as const) {
    const o = opens(rs);
    for (let i = 1; i < o.length; i++) {
      const k = Math.round((o[i]! - o[0]!) / period);
      assert(Math.abs(o[i]! - o[0]! - k * period) <= 3, `opens ${o[i - 1]} → ${o[i]} off the ${period} µs clock`);
    }
    if (env.controllerUs) {
      const anchor = env.controllerUs(anchorNs);
      const phase = (((o[0]! - anchor) % period) + period) % period;
      assert(Math.min(phase, period - phase) <= 200, `phase ${phase} µs from the anchor`);
    }
  }
  const counted = env.motion.probe().skipped - skippedBefore;
  assert(counted >= skipped.length, `probe skipped ${counted} < ${skipped.length}`);
  return `code clock: ${ring.length} ring + ${line.length} line windows on their clocks, ${skipped.length} skipped past the deadline`;
}

/** A stereo visit with a pulse per eye: one trigger per camera. */
export async function perCameraPulse(env: VisitEnv): Promise<string> {
  await env.strobe?.(1500, 4000);
  const records = await tour(
    env,
    [
      { id: 3, target: { volts: { x: 10, y: 0 } }, settleUs: 500, pulseUs: [1500, 4000] },
      { id: 4, target: { volts: { x: -10, y: 0 } }, settleUs: 500, dwellUs: 2000 },
    ],
    600,
  );
  const split = records.filter((r) => r.visitId === 3);
  const left = split.filter((r) => r.cameras.join() === "L");
  const right = split.filter((r) => r.cameras.join() === "R");
  assert(left.length > 5 && right.length > 5 && left.length + right.length === split.length, json(split.map((r) => r.cameras)));
  const ok = await okOrFiredLate(env);
  assert(left.every((r) => r.pulseUs === 1500 && r.left!.pulseUs === 1500 && r.right === null && ok(r)), json(left.map((r) => [r.pulseUs, r.status, r.right])));
  assert(right.every((r) => r.pulseUs === 4000 && r.right!.pulseUs === 4000 && r.left === null && ok(r)));
  for (const l of left) {
    const r = right.find((x) => Math.abs(Number(x.plannedOpenUs - l.plannedOpenUs)) <= 2);
    if (r) assert.equal(Number(l.plannedOpenUs - r.plannedOpenUs), 1, "the longer pulse opens first");
  }
  const both = records.filter((r) => r.visitId === 4);
  assert(both.every((r) => r.cameras.join() === "L,R" && r.left!.pulseUs === 2000 && r.right!.pulseUs === 2000));
  await env.strobe?.(2000, 2000);
  return `per-camera pulse: ${left.length} L at 1500 µs + ${right.length} R at 4000 µs`;
}

/** Alternating mono visits: one camera's readout overlaps the other eye's visit. */
export async function readout(env: VisitEnv): Promise<string> {
  const READOUT = 15_000;
  env.motion.setReadout({ L: READOUT, R: READOUT });
  const records = await tour(
    env,
    [
      { id: 5, eye: "L", target: { volts: { x: 10, y: 2 } }, settleUs: 300, dwellUs: 2000 },
      { id: 6, eye: "R", target: { volts: { x: -10, y: -2 } }, settleUs: 300, dwellUs: 2000 },
    ],
    800,
  );
  const of = (cam: string) =>
    records.filter((r) => (r.visitId === 5 || r.visitId === 6) && r.cameras.join() === cam && r.status === "Ok");
  const left = of("L"), right = of("R");
  assert(left.length > 10 && right.length > 10, `L ${left.length}, R ${right.length}`);
  let overlaps = 0;
  for (const [mine, other] of [[left, right], [right, left]] as const) {
    const o = opens(mine);
    for (let i = 1; i < o.length; i++)
      assert(o[i]! - o[i - 1]! >= 2000 + READOUT, `camera reopened ${o[i]! - o[i - 1]!} µs after its open`);
    for (const t of opens(other)) if (o.some((x) => t > x + 2000 && t < x + 2000 + READOUT)) overlaps++;
  }
  assert(overlaps > 5, `no visit inside the other camera's readout (${overlaps})`);
  const cadence = (Number(right.at(-1)!.plannedOpenUs) - Number(right[0]!.plannedOpenUs)) / (right.length - 1);
  assert(cadence < 2 * (2000 + READOUT), `R cadence ${cadence} µs: readouts serialised`);

  // A request inside a camera's readout overlaps it.
  const id = env.motion.expose({ cameras: ["L"], pulseUs: 500, atNs: steadyNowNs() + 40_000_000n });
  await waitUntil(() => env.exposures.some((r) => r.requestId === id), 2000, "request record");
  const status = env.exposures.find((r) => r.requestId === id)!.status;
  assert(status === "Overlap" || status === "Ok", status);
  env.motion.setReadout({});
  return `readout ${READOUT} µs: per camera spacing kept, ${overlaps} windows in the other camera's readout, R every ${(cadence / 1e3).toFixed(1)} ms`;
}

/** A follow accepted on the old limits and refused at its splice on the new ones, in one planner batch, keeps the tour. */
export async function resumeAfterRefusal(env: VisitEnv): Promise<string> {
  await env.motion.visits(
    [
      { id: 9, target: { volts: { x: 12, y: 0 } }, settleUs: 500, dwellUs: 2000 },
      { id: 10, target: { volts: { x: -12, y: 3 } }, settleUs: 500, dwellUs: 2000 },
    ],
    { repeat: true },
  );
  await sleep(400);
  const fault = env.faults.length;
  env.motion.__stall(60);
  await sleep(20);
  env.motion.follow("both", { volts: { x: 100, y: 0 } });
  env.motion.setCalibration({ id: "resume", limits: { rangeD: Math.round(50 * (65535 / 400)) } });
  await sleep(300);
  const from = env.exposures.length;
  await sleep(400);
  const refused = env.faults.slice(fault).filter((f) => f.kind === "plan");
  assert(refused.length >= 1, `no refusal: ${json(env.faults.slice(fault))}`);
  const probe = env.motion.probe();
  assert(
    probe.lanes.every((l) => l.program.kind === "tour" && l.state === "streaming"),
    json({ lanes: probe.lanes.map((l) => [l.state, l.program.kind]), faults: env.faults.slice(fault) }),
  );
  const after = env.exposures.slice(from).filter((r) => r.origin === "visit");
  assert(after.length > 10 && after.every((r) => r.visitId === 9 || r.visitId === 10), json(after.map((r) => r.visitId)));
  env.motion.setCalibration({ id: "resume" });
  return `tour kept through a follow refused at its splice (${refused.map((f) => f.detail).join(", ")}), ${after.length} visits after`;
}
