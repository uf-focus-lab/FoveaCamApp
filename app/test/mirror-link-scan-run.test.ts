// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The order of the lease and camera calls that start, change and end a scan.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Eye } from "@lib/eyes";

const { calls, arm } = vi.hoisted(() => ({ calls: [] as string[], arm: { fails: false } }));
vi.mock("@orchestrator/camera-settings", async (original) => ({
  ...await original<object>(),
  holdTriggeredCameras: () => ({
    async arm(side: Eye, pulseUs: number) {
      calls.push(`arm ${side}`);
      if (arm.fails) throw new Error("lost");
      return { exposure_mode: "TriggerWidth", exposure_us: pulseUs, frame_rate: 10 };
    },
    limits: () => ({ frame_rate_max: 200, readout_us: 0 }),
    async restore() { calls.push("restore cameras"); return []; },
  }),
}));
vi.mock("@orchestrator/motion-node", async (original) => ({ ...await original<object>(), motionNode: () => ({ bound: { connected: true } }) }));
vi.mock("@orchestrator/diagnostics", async (original) => ({ ...await original<object>(), report: () => {} }));
vi.mock("@orchestrator/time-align", async (original) => ({ ...await original<object>(), hostNowNs: () => 1_000_000_000n }));
import { DEFAULT_SCAN_PROFILE } from "@modules/mirror-link/contract";
import { eyeScanPlan } from "@modules/mirror-link/scan-program";
import { createScanRun, type ScanRunDeps } from "@modules/mirror-link/scan-run";
import { createTriggerOpChain } from "@lib/trigger-sync";

beforeEach(() => { calls.length = 0; arm.fails = false; });
afterEach(() => void vi.useRealTimers());

const SETTLE_MS = 300;

/** Every call the scan makes, in order; request ids count from 1. */
function make() {
  const say = (call: string) => () => void calls.push(call);
  const is = { amp: 1, hz: 10, halted: false, refuse: null as string | null };
  let ids = 0;
  const telemetry: any = {};
  const lease = {
    setReadout() {},
    async prepareScan(side: Eye) { calls.push(`prepare ${side}`); },
    async scan(side: Eye, program: any, { phaseAnchorNs }: any) {
      calls.push(`scan ${side}`);
      if (is.refuse) throw Object.assign(new Error("too fast"), { code: is.refuse });
      const { periodUs } = program.shape;
      const drawn = { periodUs, rows: 0, rowUs: periodUs, turnUs: 0, backUs: 0, sweeps: [{ startUs: 0, lengthUs: periodUs / 2 }],
        validFraction: 1, fastest: false, reach: 1, toleranceD: 60, residualD: 0, residualRad: 0, limitUse: { acceleration: 0, slew: 0, voltage: 0 } };
      return { [side === "L" ? "left" : "right"]: drawn, phaseAnchorNs };
    },
    expose({ cameras, replaces }: any) { calls.push(`expose ${cameras}${replaces.length ? ` for ${replaces}` : ""}`); return ++ids; },
    cancelExposure: (id: number) => void calls.push(`cancel ${id}`),
  };
  const refusals: any = { L: null, R: null };
  const triple = { leases: {} } as any;
  const run = createScanRun({
    s: { telemetry: (patch: object) => void Object.assign(telemetry, patch), stateRevision: 1 },
    pose: { tracked: false, eyeCenter: () => ({ x: 0, y: 0 }), aim: say("aim") },
    settings: { planFor: () => eyeScanPlan({ ...DEFAULT_SCAN_PROFILE, scan_mode: "ellipse", scan_amp: is.amp, scan_hz: is.hz }), tell() {}, limitRate() {} },
    drawing: { refusals, setRefusal: (side: Eye, refusal: unknown) => { refusals[side] = refusal; }, drawSoon() {}, drawScanGeometry() {} },
    vergence: { flown: () => ({ verge: 0, shift: 0 }), stay() {}, sync() {}, stopAutomatic() {} },
    wiring: {
      holdCameras: say("hold cameras"), syncScanPipes: say("pipes"), retireScanPipes: say("no pipes"),
      async releaseCameras(restore: () => Promise<void>, leave = () => {}) { leave(); await restore(); calls.push("let cameras go"); },
    },
    gains: () => ({ applyEye: async (side: Eye) => void calls.push(`gain ${side}`), apply: async (doing?: string) => void calls.push(`gains ${doing ?? "flown"}`) }),
    lock: { offsetNs: { L: 0, R: 0 }, edited() {}, reset() {} },
    readers: { sync() {}, reset() {} },
    triple: () => triple,
    motion: () => ({ lease, get halted() { return is.halted; }, calibrated: true, steerable: () => true }),
    streamFaults: () => ({}), focalPx: () => null, queue: createTriggerOpChain(), publishScanGeometry() {},
  } as unknown as ScanRunDeps);
  run.open();
  return {
    run, is, telemetry,
    async took(what: () => unknown) { calls.length = 0; await what(); return [...calls]; },
    /** An edit, until it has settled. */
    async edit(set: { amp?: number; hz?: number }) {
      vi.useFakeTimers();
      Object.assign(is, set);
      run.scheduleReplace();
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      vi.useRealTimers();
      await new Promise(done => setTimeout(done));
    },
  };
}
const START = ["prepare L", "prepare R", "scan L", "scan R", "hold cameras", "arm L", "arm R", "expose L", "expose R", "pipes", "gain L", "gain R"];
const RELEASE = ["restore cameras", "let cameras go", "gains preview"];

it("flies both eyes, holds the cameras, then arms and exposes them; a Stop aims before it restores", async () => {
  const { run, took } = make();
  expect(await took(() => run.start())).toEqual(START);
  expect(await took(() => run.start())).toEqual([]);
  expect(await took(run.stop)).toEqual(["cancel 1", "cancel 2", "aim", "no pipes", ...RELEASE]);
  expect(run.run).toBeNull();
});

it("an edit flies on the exposures it has; new ones take over for a new period; asking for what flies sends nothing", async () => {
  const { run, edit, took } = make();
  await run.start();
  expect(await took(() => edit({ amp: 2 }))).toEqual(["prepare L", "prepare R", "scan L", "scan R", "pipes", "gains flown"]);
  expect(await took(() => edit({ hz: 20 }))).toEqual([
    "prepare L", "prepare R", "scan L", "expose L for 1", "scan R", "expose R for 2", "pipes", "gains flown",
  ]);
  expect(await took(() => edit({ hz: 20 }))).toEqual([]);
});

it("a refused edit leaves the scan flying, and taking it back sends nothing", async () => {
  const { run, is, edit, took } = make();
  await run.start();
  is.refuse = "Slew";
  expect((await took(() => edit({ amp: 3 }))).filter(call => !call.startsWith("prepare"))).toEqual(["scan L", "scan R", "scan L", "scan R"]);
  const flying = run.run!.eyes.L.plan.profile.scan_amp;
  expect([run.active, flying]).toEqual([true, 1]);
  is.refuse = null;
  expect(await took(() => edit({ amp: 1 }))).toEqual([]);
});

it("a camera that cannot be armed ends the start as a Stop does, and says why", async () => {
  const { run, telemetry, took } = make();
  arm.fails = true;
  expect(await took(() => run.start())).toEqual([...START.slice(0, 6), "aim", "no pipes", ...RELEASE]);
  expect([run.active, telemetry.scan_blocked.kind]).toEqual([false, "exposure"]);
});

it("a halt or a Stop overtakes a start asked before it", async () => {
  for (const overtake of ["halted", "stop"] as const) {
    const { run, took } = make();
    expect(await took(async () => {
      const started = run.start();
      const ended = run[overtake]();
      expect(await started).toBe(false);
      await ended;
    })).not.toContain("arm L");
    expect(run.active).toBe(false);
  }
});

it("nothing is replanned while the output is off, and no start succeeds once closed", async () => {
  const { run, is, edit, took } = make();
  await run.start();
  is.halted = true;
  expect(await took(() => edit({ amp: 2 }))).toEqual([]);
  await run.stop();
  run.close();
  expect(await took(() => run.start())).toEqual([]);
});
