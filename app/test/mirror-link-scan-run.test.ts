// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The order of the lease and camera calls that start, change and end a scan.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExposureRecord } from "core/Motion";
import type { Eye } from "@lib/eyes";
import type { RecordedInForce } from "../../docs/schema/fovea.js";

const { calls, arm, during, reports } = vi.hoisted(() => ({
  calls: [] as string[], arm: { fails: null as Eye | null, unrestored: [] as string[] }, reports: [] as string[],
  /** What lands while the named call is still open. A search goes on until the promise it answers ends, or for good. */
  during: {} as Record<string, (() => void | Promise<void>) | undefined>,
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
    async restore() { calls.push("restore cameras"); during["restore cameras"]?.(); return arm.unrestored; },
  }),
}));
vi.mock("@orchestrator/motion-node", async (original) => ({ ...await original<object>(), motionNode: () => ({ bound: { connected: true } }) }));
vi.mock("@orchestrator/diagnostics", async (original) => ({ ...await original<object>(), report: (_who: string, what: string) => void reports.push(what) }));
vi.mock("@orchestrator/time-align", async (original) => ({ ...await original<object>(), hostNowNs: () => 1_000_000_000n }));
import { endsPrograms, type LeaseFault } from "@orchestrator/motion-node";
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from "@modules/mirror-link/contract";
import { createEyeLane } from "@modules/mirror-link/eye-lane";
import { eyeScanPlan } from "@modules/mirror-link/scan-program";
import { createScanRun, type ScanRunDeps } from "@modules/mirror-link/scan-run";
import { createTriggerOpChain } from "@lib/trigger-sync";

beforeEach(() => { calls.length = reports.length = 0; arm.fails = null; arm.unrestored = []; for (const call in during) delete during[call];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => void vi.useRealTimers());

const SETTLE_MS = 300;

/** Every call the scan makes, in order; request ids count from 1. */
function make() {
  const say = (call: string) => () => void calls.push(call);
  const is = { mode: "ellipse" as ScanProfile["scan_mode"], amp: 1, hz: 10, halted: false, refuse: null as string | null, refuses: null as Eye | null, revision: 1 };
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
      await (lands() ?? new Promise(() => {}));
    },
    async scan(side: Eye, program: any, { phaseAnchorNs }: any) {
      calls.push(`scan ${side}`);
      if (is.refuse && (is.refuses ?? side) === side) throw Object.assign(new Error("too fast"), { code: is.refuse });
      const periodUs = program.fastest?.periodUs ?? program.shape.periodUs;
      const drawn = { periodUs, rows: 0, rowUs: periodUs, turnUs: 0, backUs: 0, sweeps: [{ startUs: 0, lengthUs: periodUs / 2 }],
        validFraction: 1, fastest: false, reach: 1, toleranceD: 60, residualD: 0, residualRad: 0, limitUse: { acceleration: 0, slew: 0, voltage: 0 } };
      return { [side === "L" ? "left" : "right"]: drawn, phaseAnchorNs };
    },
    expose({ cameras, replaces }: any) { calls.push(`expose ${cameras}${replaces.length ? ` for ${replaces}` : ""}`); return ++ids; },
    cancelExposure: (id: number) => void calls.push(`cancel ${id}`),
  };
  const refusals: any = { L: null, R: null };
  const motion = () => ({ lease, get halted() { return is.halted; }, calibrated: true, steerable: () => !(is.halted = false) });
  const triple = { leases: {} } as any, queue = createTriggerOpChain();
  const run = createScanRun({
    s: { telemetry: (patch: object) => void Object.assign(telemetry, patch), get stateRevision() { return is.revision; } },
    pose: { tracked: false, eyeCenter: () => ({ x: 0, y: 0 }), aim: say("aim") },
    idle: { scan: (_eye, play) => play() },
    settings: { planFor: () => eyeScanPlan({ ...DEFAULT_SCAN_PROFILE, scan_mode: is.mode, scan_amp: is.amp, scan_hz: is.hz }), tell() {}, limitRate() {}, takeLimits() {} },
    drawing: { refusals, setRefusal: (side: Eye, refusal: unknown) => { refusals[side] = refusal; }, drawSoon() {}, drawScanGeometry() {} },
    vergence: { flown: () => ({ verge: 0, shift: 0 }), stay() {}, sync() {}, stopAutomatic() {} },
    wiring: {
      holdCameras: say("hold cameras"), syncScanPipes() { calls.push("pipes"); during["pipes"]?.(); }, retireScanPipes: say("no pipes"),
      async releaseCameras(restore: () => Promise<void>, leave = () => {}) { leave(); await restore(); calls.push("let cameras go"); },
    },
    gains: { async applyEye(side: Eye) { calls.push(`gain ${side}`); during[`gain ${side}`]?.(); }, apply: async (flies: object | null) => void calls.push(`gains ${flies ? "flown" : "preview"}`) },
    lane: createEyeLane({ motion } as any), lock: { edited() {}, reset() {} },
    tellReaders: (scanning: boolean) => void told.push(scanning),
    triple: () => triple,
    motion,
    streamFaults: () => ({}), focalPx: () => null, queue,
  } as unknown as ScanRunDeps);
  type Edit = Partial<Pick<typeof is, "mode" | "amp" | "hz" | "refuse">>;
  /** A write of the settings, at once: the state has a new revision. */
  function change(set: Edit) { Object.assign(is, set, { revision: is.revision + 1 }); run.scheduleReplace(); }
  const settle = async () => { await vi.advanceTimersByTimeAsync(SETTLE_MS); await queue(async () => {}); };
  run.open();
  return {
    run, is, telemetry, refusals, told,
    /** A fault of the lease, until the scan has answered it. */
    async fault(fault: object) { is.halted ||= endsPrograms(fault as LeaseFault); run.onFault(fault as Parameters<typeof run.onFault>[0]); await queue(async () => {}); },
    async took(what: () => unknown) { calls.length = 0; await what(); return [...calls]; },
    /** An edit, until it has settled. */
    async edit(set: Edit) { change(set); await settle(); },
    change,
    /** What a recording is told the left eye flies, or the right one, from now on. */
    follow() {
      const told: RecordedInForce[] = [];
      run.followInForce(record => void told.push(record));
      return (eye: Eye) => told.filter(record => record.eye === eye).map(record => record.inForce);
    },
    /** An exposure of request `requestId`, as its record arrives. */
    exposed: (side: Eye, requestId: number, triggerNs = 5n) => run.onExposure({
      id: 1, cameras: [side], origin: "request", status: "Ok", requestId, triggerNs, triggerUs: 1n, plannedOpenUs: 1n,
    } as unknown as ExposureRecord),
    /** A started scan, past the settle every start ends with. */
    async fly() { await run.start(); await settle(); },
    settle,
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

it("a halt, a Stop or a cancelled call leaves the start where it is, and restores what was armed", async () => {
  const left = {
    "prepare L": ["prepare L", "prepare R", "no pipes", "let cameras go", "gains preview"],
    "arm L": [...START.slice(0, 6), "aim", "no pipes", ...RELEASE],
    "gain L": [...START.slice(0, 11), "cancel 1", "cancel 2", "aim", "no pipes", ...RELEASE],
  };
  const nothingFlies = ["aim", "no pipes", "let cameras go", "gains preview", "aim"];
  for (const [at, calls] of Object.entries(left)) for (const overtake of ["halt", "stop", "cancel"]) {
    const { run, fault, took } = make(), call = new AbortController();
    let ended: Promise<void> | undefined;
    during[at] = () => {
      if (overtake === "cancel") return call.abort();
      if (overtake === "halt") run.halted();
      ended = overtake === "halt" ? fault(HALT) : run.stop();
    };
    expect(await took(async () => {
      expect(await run.start(call.signal)).toBe(false);
      await ended;
    }), `${overtake} in ${at}`).toEqual(overtake === "stop" ? [...calls, ...nothingFlies] : calls);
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

it("a start one eye's planner refuses arms no camera, and aims the eye that already flew", async () => {
  const { run, is, telemetry, refusals, took } = make();
  Object.assign(is, { refuse: "Range", refuses: "R" });
  expect(await took(() => run.start())).toEqual([...START.slice(0, 4), "aim", "no pipes", "let cameras go", "gains preview"]);
  expect([run.active, telemetry.scan_blocked.kind, refusals.L, refusals.R.fault]).toEqual([false, "refused", null, "Range"]);
});

it("a search that takes long is shown until it ends", async () => {
  const { run, telemetry } = make();
  during["prepare L"] = () => {};
  const started = run.start();
  await vi.advanceTimersByTimeAsync(149);
  expect(telemetry.scan_preparing).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(telemetry.scan_preparing).toBe(true);
  await run.stop();
  expect([await started, telemetry.scan_preparing]).toEqual([false, false]);
});

it("an edit made while the scan starts flies once it runs", async () => {
  const { run, change, fly } = make();
  during["arm L"] = () => change({ hz: 20 });
  await fly();
  expect(run.run!.eyes.L.plan.hz).toBe(20);
});

it("of many edits at once only the newest is asked for", async () => {
  const { run, fly, change, settle, took } = make();
  await fly();
  expect(await took(async () => {
    for (const hz of [11, 12, 13]) change({ hz });
    await settle();
  })).toEqual(["prepare L", "prepare R", "scan L", "expose L for 1", "scan R", "expose R for 2", "pipes", "gains flown"]);
  expect(run.run!.eyes.L.plan.hz).toBe(13);
});

it("an edit a newer command superseded blames no control and leaves the scan flying", async () => {
  const { run, refusals, fly, edit } = make();
  await fly();
  await edit({ amp: 3, refuse: "Superseded" });
  expect([run.active, run.settling, run.run!.eyes.L.plan.profile.scan_amp, refusals.L]).toEqual([true, false, 1, null]);
  await edit({ refuse: null });
  expect(run.run!.eyes.L.plan.profile.scan_amp).toBe(3);
});

it("says which camera settings did not come back", async () => {
  const { run, fly } = make();
  await fly();
  arm.unrestored = ["L TriggerActivation: locked"];
  await run.stop();
  expect(reports).toEqual([expect.stringMatching(/restore incomplete: L TriggerActivation/)]);
});

it("is settling until both eyes expose on their new windows; an exposure of the old ones counts for nothing", async () => {
  const { run, telemetry, fly, edit, exposed } = make();
  await fly();
  await edit({ hz: 20 });
  exposed("L", 1);
  exposed("R", 2);
  expect([telemetry.scan_settling, run.run!.eyes.L.lastOkTriggerNs]).toEqual([true, 0n]);
  exposed("L", 3, 7n);
  expect(run.settling).toBe(true);
  exposed("R", 4);
  expect([telemetry.scan_settling, run.run!.eyes.L.lastOkTriggerNs]).toEqual([false, 7n]);
});

it.each([
  [{ source: "actuation", kind: "closed", detail: "The controller disconnected" }, "Mirror output is off · The controller disconnected"],
  [{ source: "planner", kind: "hostStale", lane: null, detail: "host unresponsive" }, "Stopped: the app stalled"],
])("a stream that ends (%o) ends the scan and the edit under way", async (ends, title) => {
  const { run, telemetry, fly, change, fault } = make();
  await fly();
  change({ hz: 20 });
  expect(run.settling).toBe(true);
  await fault(ends);
  expect([run.active, run.settling, telemetry.scan_blocked.title]).toEqual([false, false, title]);
  expect(reports).toEqual([]);
});

it("a scan that fails by itself says so in the tray too", async () => {
  const { run, telemetry, fly, edit } = make();
  await fly();
  during["pipes"] = () => { throw new Error("no memory"); };
  await edit({ amp: 2 });
  expect([run.active, telemetry.scan_blocked.kind, reports]).toEqual([false, "stopped", ["scan pipe rebuild failed: no memory"]]);
});

it("a command while the cameras are restored after a halt leaves no reason on screen", async () => {
  const { run, is, telemetry, fly, fault } = make();
  await fly();
  during["restore cameras"] = () => { is.halted = false; };
  await fault(HALT);
  expect([run.active, telemetry.scan_blocked]).toEqual([false, null]);
  expect(reports).toEqual([HALT.detail]);
});

// What a recording is told: the revision of the settings each eye flies, null while an edit is under way.

it("an edit is in force once a whole pass flew on it, and nothing is once the scan ends", async () => {
  const { run, is, fly, edit, follow } = make();
  expect(follow()("L")).toEqual([]);
  await fly();
  const told = follow();
  expect([told("L"), told("R")]).toEqual([[1], [1]]);
  await edit({ amp: 2 });
  is.revision++; // a setting the scan does not fly
  run.scheduleReplace();
  expect(told("L")).toEqual([1, null, 2]);
  await run.stop();
  expect([told("L"), told("R")]).toEqual([[1, null, 2, null], [1, null, 2, null]]);
  expect(follow()("L")).toEqual([]);
});

it("is in force from a whole pass after the edit was taken", async () => {
  const { run, fly, edit } = make(), from: bigint[] = [];
  await fly();
  run.followInForce(({ eye, inForce, atSteadyNs }) => { if (eye === "L" && inForce === 2) from.push(BigInt(atSteadyNs)); });
  await edit({ amp: 2 });
  const { settledAtNs, applied } = run.run!.eyes.L;
  expect(from).toEqual([(settledAtNs > run.settledNs ? settledAtNs : run.settledNs) + BigInt(1000 * (applied.periodUs + applied.windows[0]!.pulseUs))]);
});

it("a refused edit leaves the settings last flown in force, also when it is refused late", async () => {
  const { fly, edit, settle, fault, follow } = make();
  await fly();
  await edit({ amp: 2 });
  const told = follow();
  await edit({ amp: 3, refuse: "Range" });
  await edit({ amp: 4, refuse: null });
  expect(told("L")).toEqual([2, null, 2, null, 4]);
  await edit({ hz: 20 });
  await fault({ source: "planner", kind: "plan", lane: "L", detail: "Range" });
  await settle();
  expect([told("L").at(-1), told("R").at(-1)]).toEqual([4, 5]);
});

/** A Sawtooth whose edit flies on the turns in hand, while its settle searches for its own until `found`. */
async function searching(refuse: string | null = null) {
  const made = make(), search = { found() {} };
  made.is.mode = "sawtooth";
  await made.fly();
  made.change({ amp: 2, refuse });
  await vi.advanceTimersByTimeAsync(100);
  during["prepare L"] = () => new Promise<void>(resolve => { search.found = resolve; });
  await vi.advanceTimersByTimeAsync(SETTLE_MS - 100);
  return { ...made, search };
}

it("is settling while an edit waits behind the settle of the one before", async () => {
  const { run, change, settle, search } = await searching();
  change({ amp: 3 });
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  search.found();
  await vi.advanceTimersByTimeAsync(0);
  expect(run.settling).toBe(true);
  delete during["prepare L"];
  search.found();
  await settle();
  expect([run.settling, run.run!.eyes.L.plan.profile.scan_amp]).toEqual([false, 3]);
});

it("no settings are in force while an edit is under way behind one that is refused", async () => {
  const { is, change, settle, follow, search } = await searching("Range");
  const told = follow();
  change({ amp: 3 });
  delete during["prepare L"];
  search.found();
  await vi.advanceTimersByTimeAsync(0);
  expect(told("L")).toEqual([null]);
  is.refuse = null;
  await settle();
  expect(told("L")).toEqual([null, 3]);
});
