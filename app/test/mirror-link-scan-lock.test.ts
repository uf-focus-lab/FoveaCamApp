// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// When the optical lock may step a Snake's phase, and what it says meanwhile.

import { beforeEach, expect, it, vi } from "vitest";
import type { Eye } from "@lib/eyes";

type Worker = { result(message: object): void; ended: boolean };
const now = vi.hoisted(() => ({ ms: 0, workers: [] as Worker[] }));
vi.mock("@orchestrator/diagnostics", () => ({ report() {} }));
vi.mock("@orchestrator/time-align", () => ({ hostNowNs: () => BigInt(now.ms) * 1_000_000n }));
vi.mock("@orchestrator/vision-worker-host", () => ({
  createVisionWorker: (_init: object, result: Worker["result"]) => {
    const worker: Worker = { result, ended: false };
    now.workers.push(worker);
    return { terminate() { worker.ended = true; } };
  },
}));
import { DEFAULT_SCAN_PROFILE } from "@modules/mirror-link/contract";
import { createScanLock, type ScanLockDeps } from "@modules/mirror-link/scan-lock";
import { appliedScan, eyeScanPlan, nominalTiming } from "@modules/mirror-link/scan-program";

beforeEach(() => { now.ms = 0; now.workers.length = 0; });

/** Longer than a pass of the Snake below, which exposes its batches over two frames of 100 ms. */
const PASS_MS = 300;
/** Rows in antiphase are a quarter blink off, four blinks a row of 5 ms. */
const ANTIPHASE_US = 5000 / 16;
const REFERENCE_NS = 1000n;

function make(rows = 16) {
  const plan = eyeScanPlan({ ...DEFAULT_SCAN_PROFILE, scan_mode: "zigzag", zigzag_rows: rows, zigzag_batch_rows: 4,
    zigzag_row_duration_us: 4000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 20_000 });
  const eye = { plan, applied: appliedScan(plan, nominalTiming(plan), 2000), center: { x: 0, y: 0 }, revision: 1,
    referenceNs: REFERENCE_NS, anchorNs: REFERENCE_NS, settledAtNs: 0n };
  const is = { settling: false, settledNs: 0n, refusal: null as object | null };
  const steps: bigint[] = [], telemetry: any = {}, offsetNs = { L: 0, R: 0 };
  const lock = createScanLock({
    s: { state: { snake_lock: { L: true, R: false } }, telemetry: (patch: object) => void Object.assign(telemetry, patch) },
    triple: () => ({ leases: {} }),
    eyes: () => ({ L: eye, R: eye }),
    settling: () => is.settling,
    settledNs: () => is.settledNs,
    scanPipe: () => "scan/L",
    readers: { openReader: () => ({ input: {}, epoch: 1 }), closeReader() {} },
    lane: {
      offsetNs,
      shift: (side: Eye, byNs: number) => { offsetNs[side] += byNs; },
      unshift() { offsetNs.L = offsetNs.R = 0; },
      anchorFor: (side: Eye, _plan: object, referenceNs: bigint) => referenceNs + BigInt(offsetNs[side]),
      play: async (_side: Eye, _plan: object, _center: object, { phaseAnchorNs }: { phaseAnchorNs: bigint }) => {
        steps.push(phaseAnchorNs);
        return { refusal: is.refusal };
      },
      expose() { eye.settledAtNs = BigInt(now.ms) * 1_000_000n; },
    },
  } as unknown as ScanLockDeps);
  lock.sync();
  return {
    lock, is, eye, steps, offsetNs,
    feedback: () => telemetry.snake_feedback.L,
    /** A sample of pictures taken now, until the step it asks for is flown. */
    async look(misaligned: number | null | undefined, values: object = {}) {
      now.workers.at(-1)!.result({ kind: "result", frames: [], values: {
        frames: 8, lit: 8, spacingMs: 60, matched: 1, dropped: 0, restarts: 0, misaligned, deviceTimestamp: now.ms * 1e6, ...values } });
      await new Promise(setImmediate);
    },
  };
}

it("steps the anchor by how far off the rows are, once a whole pass was exposed at the last one", async () => {
  const { eye, steps, look, feedback } = make();
  now.ms = 100;
  await look(.5);
  expect(steps).toEqual([]);
  now.ms = PASS_MS;
  const [first, second] = [look(.5), look(.5)];
  await Promise.all([first, second]);
  const stepped = REFERENCE_NS + BigInt(.5 * ANTIPHASE_US * 1000);
  expect([steps, eye.anchorNs]).toEqual([[stepped], stepped]);
  expect(feedback()).toMatchObject({ status: "Searching", misaligned: .5, offsetUs: .5 * ANTIPHASE_US });
  now.ms += 100;
  await look(.5);
  expect(steps).toHaveLength(1);
});

it("waits out an edit, then a pass flown after it", async () => {
  const { is, steps, look } = make();
  now.ms = PASS_MS;
  is.settling = true;
  await look(.5);
  is.settling = false;
  is.settledNs = BigInt(now.ms) * 1_000_000n;
  now.ms += 100;
  await look(.5);
  expect(steps).toEqual([]);
  now.ms += PASS_MS;
  await look(.5);
  expect(steps).toHaveLength(1);
});

it("tracks on two good samples, and no more from an edit until pictures taken after it", async () => {
  const { lock, look, feedback } = make();
  now.ms = PASS_MS;
  await look(.05);
  await look(.05);
  expect(feedback().status).toBe("Tracking");
  lock.edited("L");
  expect(feedback()).toMatchObject({ status: "Searching", misaligned: null });
  await look(.05);
  await look(.05);
  expect(feedback().status).toBe("Searching");
  now.ms += PASS_MS;
  await look(.05);
  await look(.05);
  expect(feedback().status).toBe("Tracking");
});

it("says what the detector sees, and why it reads nothing, without a step", async () => {
  const { steps, look, feedback } = make();
  now.ms = PASS_MS;
  await look(undefined, { frames: 40, lit: 0, matched: .5 });
  expect(feedback()).toMatchObject({ status: "Searching", frames: 40, lit: 0, matched: .5, misaligned: null });
  await look(null, { fault: "small" });
  expect(feedback()).toMatchObject({ status: "Unreadable", misaligned: null, fault: "small" });
  expect(steps).toEqual([]);
  expect(make(8).feedback()).toMatchObject({ status: "Check timing" });
});

it("takes back a step the mirror refused, and stops", async () => {
  const { is, eye, offsetNs, look, feedback } = make();
  is.refusal = { fault: "Slew" };
  now.ms = PASS_MS;
  await look(.5);
  expect([offsetNs.L, eye.anchorNs, now.workers[0]!.ended]).toEqual([0, REFERENCE_NS, true]);
  expect(feedback().status).toBe("Refused");
});

it("keeps the way the clocks drift for the lock after it, until the scan ends", async () => {
  const { lock, offsetNs, look } = make();
  const step = async (misaligned: number) => {
    now.ms += PASS_MS;
    const before = offsetNs.L;
    await look(misaligned);
    return (offsetNs.L - before) / 1000;
  };
  const track = async () => { await step(.05); await step(.05); };
  const replace = () => { lock.stop("L"); lock.sync(); };
  await track();
  expect(await step(.14)).toBeCloseTo(.07 * ANTIPHASE_US, 1);
  expect(await step(.3)).toBeLessThan(0);
  await track();
  replace();
  await track();
  expect(await step(.14)).toBeCloseTo(-.14 * ANTIPHASE_US, 1);
  lock.reset();
  expect(offsetNs.L).toBe(0);
  replace();
  await track();
  expect(await step(.14)).toBeCloseTo(.07 * ANTIPHASE_US, 1);
});
