// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The order of the lease and camera calls that start, change and end a scan.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Eye } from "@lib/eyes";

const { calls, arm, during } = vi.hoisted(() => ({
  calls: [] as string[], arm: { fails: null as Eye | null },
  /** What lands while the named call is still open. */
  during: {} as Record<string, (() => void) | undefined>,
}));
vi.mock("@orchestrator/camera-settings", async (original) => ({
  ...await original<object>(),
  holdTriggeredCameras: () => ({
    async arm(side: Eye, pulseUs: number) {
      calls.push(`arm ${side}`);
      during[`arm ${side}`]?.();
      if (arm.fails === side) throw new Error("lost");
      return { exposure_mode: "TriggerWidth", exposure_us: pulseUs, frame_rate: 10 };
    },
    limits: () => ({ frame_rate_max: 200, readout_us: 0 }),
    async restore() { calls.push("restore cameras"); return []; },
  }),
}));
vi.mock("@orchestrator/motion-node", async (original) => ({ ...await original<object>(), motionNode: () => ({ bound: { connected: true } }) }));
vi.mock("@orchestrator/diagnostics", async (original) => ({ ...await original<object>(), report: () => {} }));
vi.mock("@orchestrator/time-align", async (original) => ({ ...await original<object>(), hostNowNs: () => 1_000_000_000n }));
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from "@modules/mirror-link/contract";
import { createEyeLane } from "@modules/mirror-link/eye-lane";
import { eyeScanPlan } from "@modules/mirror-link/scan-program";
import { createScanRun, type ScanRunDeps } from "@modules/mirror-link/scan-run";
import { createTriggerOpChain } from "@lib/trigger-sync";

beforeEach(() => { calls.length = 0; arm.fails = null; for (const call in during) delete during[call];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => void vi.useRealTimers());

const SETTLE_MS = 300;

/** Every call the scan makes, in order; request ids count from 1. */
function make() {
  const say = (call: string) => () => void calls.push(call);
  const is = { mode: "ellipse" as ScanProfile["scan_mode"], amp: 1, hz: 10, halted: false, refuse: null as string | null };
  let ids = 0;
  const telemetry: any = {};
  /** What the decoders were told, scanning or not. */
  const told: boolean[] = [];
  const lease = {
    setReadout() {},
    async prepareScan(side: Eye) {
      calls.push(`prepare ${side}`);
      const lands = during[`prepare ${side}`];
      if (!lands) return;
      lands();
      await new Promise(() => {}); // the search goes on: only leaving it ends the wait
    },
    async scan(side: Eye, program: any, { phaseAnchorNs }: any) {
      calls.push(`scan ${side}`);
      if (is.refuse) throw Object.assign(new Error("too fast"), { code: is.refuse });
      const periodUs = program.fastest?.periodUs ?? program.shape.periodUs;
      const drawn = { periodUs, rows: 0, rowUs: periodUs, turnUs: 0, backUs: 0, sweeps: [{ startUs: 0, lengthUs: periodUs / 2 }],
        validFraction: 1, fastest: false, reach: 1, toleranceD: 60, residualD: 0, residualRad: 0, limitUse: { acceleration: 0, slew: 0, voltage: 0 } };
      return { [side === "L" ? "left" : "right"]: drawn, phaseAnchorNs };
    },
    expose({ cameras, replaces }: any) { calls.push(`expose ${cameras}${replaces.length ? ` for ${replaces}` : ""}`); return ++ids; },
    cancelExposure: (id: number) => void calls.push(`cancel ${id}`),
  };
  const refusals: any = { L: null, R: null };
  const motion = () => ({ lease, get halted() { return is.halted; }, calibrated: true, steerable: () => true });
  const triple = { leases: {} } as any, queue = createTriggerOpChain();
  const run = createScanRun({
    s: { telemetry: (patch: object) => void Object.assign(telemetry, patch), stateRevision: 1 },
    pose: { tracked: false, eyeCenter: () => ({ x: 0, y: 0 }), aim: say("aim") },
    settings: { planFor: () => eyeScanPlan({ ...DEFAULT_SCAN_PROFILE, scan_mode: is.mode, scan_amp: is.amp, scan_hz: is.hz }), tell() {}, limitRate() {}, takeEdits() {} },
    drawing: { refusals, setRefusal: (side: Eye, refusal: unknown) => { refusals[side] = refusal; }, drawSoon() {}, drawScanGeometry() {} },
    vergence: { flown: () => ({ verge: 0, shift: 0 }), stay() {}, sync() {}, stopAutomatic() {} },
    wiring: {
      holdCameras: say("hold cameras"), syncScanPipes: say("pipes"), retireScanPipes: say("no pipes"),
      async releaseCameras(restore: () => Promise<void>, leave = () => {}) { leave(); await restore(); calls.push("let cameras go"); },
    },
    gains: { applyEye: async (side: Eye) => void calls.push(`gain ${side}`), apply: async (flies: object | null) => void calls.push(`gains ${flies ? "flown" : "preview"}`) },
    lane: createEyeLane({ motion } as any), lock: { edited() {}, reset() {} },
    tellReaders: (scanning: boolean) => void told.push(scanning),
    triple: () => triple,
    motion,
    streamFaults: () => ({}), focalPx: () => null, queue,
  } as unknown as ScanRunDeps);
  const settle = async () => { await vi.advanceTimersByTimeAsync(SETTLE_MS); await queue(async () => {}); };
  run.open();
  return {
    run, is, telemetry, refusals, told,
    /** A fault of the lease, until the scan has answered it. */
    async fault(fault: object) { run.onFault(fault as Parameters<typeof run.onFault>[0]); await queue(async () => {}); },
    async took(what: () => unknown) { calls.length = 0; await what(); return [...calls]; },
    /** An edit, until it has settled. */
    async edit(set: Partial<Pick<typeof is, "mode" | "amp" | "hz">>) {
      Object.assign(is, set);
      run.scheduleReplace();
      await settle();
    },
    /** A started scan, past the settle every start ends with. */
    async fly() { await run.start(); await settle(); },
  };
}
const START = ["prepare L", "prepare R", "scan L", "scan R", "hold cameras", "arm L", "arm R", "expose L", "expose R", "pipes", "gain L", "gain R", "aim"];
const RELEASE = ["restore cameras", "let cameras go", "gains preview"];
const STOP = ["cancel 1", "cancel 2", "aim", "no pipes", ...RELEASE, "aim"];
const HALT = { source: "actuation", kind: "halted", detail: "output off" };

it("flies both eyes, holds the cameras, then arms and exposes them; a Stop aims before it restores", async () => {
  const { run, took } = make();
  expect(await took(() => run.start())).toEqual(START);
  expect(await took(() => run.start())).toEqual([]);
  expect(await took(run.stop)).toEqual(STOP);
  expect(run.run).toBeNull();
});

it("an edit flies on the exposures it has; new ones take over for a new period; asking for what flies sends nothing", async () => {
  const { fly, edit, took } = make();
  await fly();
  expect(await took(() => edit({ amp: 2 }))).toEqual(["prepare L", "prepare R", "scan L", "scan R", "pipes", "gains flown"]);
  expect(await took(() => edit({ hz: 20 }))).toEqual([
    "prepare L", "prepare R", "scan L", "expose L for 1", "scan R", "expose R for 2", "pipes", "gains flown",
  ]);
  expect(await took(() => edit({ hz: 20 }))).toEqual([]);
});

it("a refused edit leaves the scan flying, and taking it back sends nothing", async () => {
  const { run, is, fly, edit, took } = make();
  await fly();
  is.refuse = "Slew";
  expect((await took(() => edit({ amp: 3 }))).filter(call => !call.startsWith("prepare"))).toEqual(["scan L", "scan R", "scan L", "scan R"]);
  const flying = run.run!.eyes.L.plan.profile.scan_amp;
  expect([run.active, flying]).toEqual([true, 1]);
  is.refuse = null;
  expect(await took(() => edit({ amp: 1 }))).toEqual([]);
});

it.each([["L", 6], ["R", 7]] as const)("a camera that cannot be armed (%s) ends the start as a Stop does, and says why", async (side, sent) => {
  const { run, telemetry, took } = make();
  arm.fails = side;
  expect(await took(() => run.start())).toEqual([...START.slice(0, sent), "aim", "no pipes", ...RELEASE]);
  expect([run.active, telemetry.scan_blocked.kind]).toEqual([false, "exposure"]);
});

it("the decoders hear of every change of what flies, and of the end only at a Stop", async () => {
  const { run, told, fly, edit } = make();
  await fly();
  await edit({ hz: 20 });
  expect(new Set(told)).toEqual(new Set([true]));
  await run.stop();
  expect(told.filter(scanning => !scanning)).toEqual([false]);
  expect(told.at(-1)).toBe(false);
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

it("a halt or a Stop during the search or the arming leaves there, and restores what was armed", async () => {
  const left = {
    "prepare L": ["prepare L", "prepare R", "no pipes", "let cameras go", "gains preview"],
    "arm L": [...START.slice(0, 6), "aim", "no pipes", ...RELEASE],
  };
  const nothingFlies = ["aim", "no pipes", "let cameras go", "gains preview", "aim"];
  for (const [at, calls] of Object.entries(left)) for (const overtake of ["halt", "stop"]) {
    const { run, fault, took } = make();
    let ended: Promise<void> | undefined;
    during[at] = () => {
      if (overtake === "halt") run.halted();
      ended = overtake === "halt" ? fault(HALT) : run.stop();
    };
    expect(await took(async () => {
      expect(await run.start()).toBe(false);
      await ended;
    }), `${overtake} in ${at}`).toEqual(overtake === "halt" ? calls : [...calls, ...nothingFlies]);
    expect(run.active).toBe(false);
    delete during[at];
  }
});

it("an edit whose search a halt ends is not flown, though the output is back", async () => {
  const { run, fly, edit, fault, took } = make();
  await fly();
  let ended: Promise<void> | undefined;
  during["prepare L"] = () => {
    run.halted();
    ended = fault(HALT);
  };
  expect(await took(async () => {
    await edit({ amp: 2 });
    await ended;
  })).toEqual(["prepare L", "prepare R", ...STOP]);
  expect(run.active).toBe(false);
});

it("a halt while it flies makes a Stop's calls, and says so", async () => {
  const { run, telemetry, fly, fault, took } = make();
  await fly();
  expect(await took(() => fault(HALT))).toEqual(STOP);
  expect([run.active, telemetry.scan_blocked.kind]).toEqual([false, "halted"]);
});

it("an edit the planner refuses late: that eye's exposures go back to the scan before it, and the edit is not sent again", async () => {
  const { run, refusals, fly, edit, fault, took } = make();
  await fly();
  await edit({ hz: 20 });
  expect(await took(() => fault({ source: "planner", kind: "plan", lane: "L", detail: "Slew" }))).toEqual(["expose L for 3", "pipes", "aim"]);
  const { L, R } = run.run!.eyes;
  expect([L.plan.hz, R.plan.hz, refusals.L.fault, refusals.R]).toEqual([10, 20, "Slew", null]);
  expect(await took(() => edit({ hz: 20 }))).toEqual([]);
});

it("another pattern flies at once on the turns in hand, then on its own; the cameras stay armed", async () => {
  const { run, fly, edit, took } = make();
  await fly();
  expect(await took(() => edit({ mode: "sawtooth" }))).toEqual([
    "prepare L", "prepare R", "scan L", "expose L for 1", "scan R", "expose R for 2", "pipes", "gains flown",
    "prepare L", "prepare R", "scan L", "scan R", "pipes", "gains flown",
  ]);
  expect(run.run!.eyes.L.plan.mode).toBe("sawtooth");
});

it("nothing is replanned while the output is off, and no start succeeds once closed", async () => {
  const { run, is, fly, edit, took } = make();
  await fly();
  is.halted = true;
  expect(await took(() => edit({ amp: 2 }))).toEqual([]);
  await run.stop();
  run.close();
  expect(await took(() => run.start())).toEqual([]);
});
