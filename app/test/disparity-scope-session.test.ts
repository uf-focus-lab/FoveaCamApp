// disparity-scope over the motion node: each lane follows its eye's track,
// the IMM bricks feed the tracks natively only while the tracker follows, a
// drag places both tracks on the raw cursor ray at infinity, faults surface as
// telemetry, and the lease is released on idle.

import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { Motion } from "core/Motion";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { makeFakeDevice, makeFakeMotion, plannerFault, settle, type FakeMotion } from "./helpers/fake-device";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

type Params = { frame?: unknown; offset?: { x: number; y: number }; distanceMm?: number };

const h = vi.hoisted(() => {
  const tracker = {
    queue: [] as unknown[],
    wake: null as (() => void) | null,
    closed: false,
    end() {
      this.closed = true;
      this.wake?.();
    },
    push(r: unknown) {
      this.queue.push(r);
      this.wake?.();
    },
  };
  function createTracker() {
    tracker.closed = false;
    return {
      track_out: { pipe: () => ({ release: () => {} }) },
      arm: () => {},
      override: () => {},
      releaseOverride: () => {},
      async *[Symbol.asyncIterator]() {
        while (!tracker.closed) {
          if (tracker.queue.length) yield tracker.queue.shift();
          else await new Promise<void>((resolve) => (tracker.wake = resolve));
        }
      },
    };
  }
  const imms: Array<{ name: string; params: Params[]; released: boolean }> = [];
  function createImm(options: { name: string }) {
    const rec = { name: options.name, params: [] as Params[], released: false };
    imms.push(rec);
    return {
      measure_in: {},
      motion_out: {},
      setParams: (p: Params) => rec.params.push(p),
      probe: () => ({}),
      release: () => {
        rec.released = true;
      },
    };
  }
  return {
    tracker,
    createTracker,
    imms,
    createImm,
    triple: {} as unknown,
    workers: {} as Record<string, Record<string, string>>,
    expose: null as ((request: unknown) => () => void) | null,
    poseReady: null as null | (() => boolean),
  };
});

vi.mock("core/Tracker", () => ({
  tracker: h.createTracker,
  createImmPredictor: h.createImm,
}));
vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => h.triple,
  loadMotionCalibration: async () => ({
    calibration: { id: "steered", geometry: { baselineMm: 1 } },
    dispose: () => {},
  }),
}));
vi.mock("@orchestrator/store-hub", () => ({ read: async () => ({}) }));
vi.mock("@orchestrator/anaglyph-style", () => ({
  readAnaglyphStyle: async () => "red-cyan",
  subscribeAnaglyphStyle: () => () => {},
}));
vi.mock("@orchestrator/trigger-sync", () => ({
  createTriggerSync: (opts: { poseReady: () => boolean; expose: (request: unknown) => () => void }) => {
    h.expose = opts.expose;
    h.poseReady = opts.poseReady;
    return {
      engaged: false,
      minIntervalMs: null,
      tick: () => {},
      setActive: () => {},
      setIntent: async () => {},
      stop: async () => {},
    };
  },
}));
vi.mock("@orchestrator/vision-worker-host", () => ({
  createVisionWorker: ({ pipes, meterName }: { pipes: { role: string; shmName: string }[]; meterName: string }) => {
    const inputs = h.workers[meterName] = Object.fromEntries(pipes.map(({ role, shmName }) => [role, shmName]));
    return {
      sendParams: () => {},
      setInput: ({ role, shmName }: { role: string; shmName: string }) => { inputs[role] = shmName; },
      terminate: () => { delete h.workers[meterName]; },
    };
  },
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, stop: async () => {} }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ build: () => {}, stop: async () => {} }),
  rawTripleShot: () => null,
}));

import { applyGraph, graphReport, memoryGraph, setGraph, type Description } from "@orchestrator/graph";
import disparityScopeSession from "@modules/disparity-scope/session";
import { nodeId } from "@lib/orchestrator/graph-contract";

const FOCAL = 1000;
const CENTER = { x: 1000, y: 500 };

let node: MotionNode;
/** Node kinds that do not start. */
const refused = new Set<string>();
let motion: FakeMotion;
let close: (() => Promise<void>) | null = null;

const applied = vi.fn<(owner: string, description: Description) => void>();
const patched = vi.fn<(owner: string, id: string, params: object) => void>();

beforeEach(() => {
  const memory = memoryGraph();
  applied.mockClear();
  patched.mockClear();
  refused.clear();
  setGraph({
    ...memory,
    apply(owner, description) {
      applied(owner, description);
      if (Object.values(description.nodes ?? {}).some(({ kind }) => refused.has(kind))) throw new Error("no such tracker");
      const nodes = memory.apply(owner, description);
      if (!memory.report().some(({ id }) => id === nodeId.undistortKcf("C"))) h.tracker.end();
      return nodes;
    },
    patch(owner, id, params) {
      patched(owner, id, params);
      return memory.patch(owner, id, params);
    },
  });
  h.imms.length = 0;
  h.tracker.queue.length = 0;
  node = new MotionNode({
    open: () => {
      motion = makeFakeMotion();
      return motion as unknown as Motion;
    },
  });
  setMotionNodeForTest(node);
  const device = makeFakeDevice();
  node.bindController(device as never);
  setActiveController(device as never);
  const lease = (serial: string) => ({
    camera: { serial, getFeatureInt: (name: string) => (name === "Width" ? 2000 : 1000) },
    release: () => {},
  });
  const angle = (p: { x: number; y: number }) => ({
    x: Math.atan((p.x - CENTER.x) / FOCAL),
    y: Math.atan((p.y - CENTER.y) / FOCAL),
  });
  const ident = (v: { x: number; y: number }) => ({ ...v });
  h.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    undistort: { calibration: {}, focal: { x: FOCAL, y: FOCAL }, center: CENTER },
    conv: {
      P2A: { C: angle },
      A2P: { C: () => ({ x: 0, y: 0 }) },
      V2A: { L: ident, R: ident },
      A2V: { L: ident, R: ident },
    },
    baselineMm: 200,
    magnification: { L: null, R: null },
    zoomOverride: null,
  };
});

afterEach(async () => {
  await close?.();
  close = null;
  setActiveController(null);
  setMotionNodeForTest(null);
});

async function setup() {
  const session = disparityScopeSession();
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  const client = new Channel(b);
  const telemetry: Record<string, unknown> = {};
  client.on(topic.telemetry("disparity-scope"), (patch: Record<string, unknown>) => Object.assign(telemetry, patch));
  const state: Record<string, unknown> = {};
  client.on(topic.state("disparity-scope"), ({ key, value }: { key: string; value: unknown }) => { state[key] = value; });
  session.attach(server);
  session.subscribe(server);
  close = async () => {
    session.unsubscribe(server);
    await session.drained();
  };
  for (let i = 0; i < 10; i++) await flush();
  await settle();
  return {
    telemetry,
    state,
    reopen: async () => {
      await close!();
      session.subscribe(server);
      for (let i = 0; i < 10; i++) await flush();
      await settle();
    },
    call: (cmd: string, arg?: unknown) => client.request(topic.command("disparity-scope", cmd), arg),
    set: (key: string, value: unknown) => client.emit(topic.setState("disparity-scope"), { key, value }),
  };
}

const lastParams = (eye: "L" | "R", key: keyof Params) => {
  const imm = h.imms.find((i) => i.name === nodeId.win("disparity-scope", "imm", eye))!;
  return imm.params.filter((p) => key in p).at(-1)?.[key];
};

it("calibrates with the session baseline and points each lane at its eye's track", async () => {
  await setup();
  expect(node.owners()).toEqual({ L: "disparity-scope", R: "disparity-scope" });
  expect(motion.setCalibration).toHaveBeenLastCalledWith({ id: "steered", geometry: { baselineMm: 200 } });
  expect(motion.follow).toHaveBeenCalledWith("L", { track: 1 });
  expect(motion.follow).toHaveBeenCalledWith("R", { track: 2 });
  expect(motion.linkTrack).toHaveBeenCalledTimes(2);
  expect(h.imms).toHaveLength(2);
});

it("feeds the tracks natively only while the tracker follows", async () => {
  const { call, set } = await setup();
  for (const eye of ["L", "R"] as const) expect(lastParams(eye, "frame")).toBeUndefined();

  set("tracker_enabled", true);
  await settle();
  h.tracker.push({ found: true, center: { x: 1100, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, overridden: false });
  await settle();
  for (const eye of ["L", "R"] as const)
    expect(lastParams(eye, "frame")).toEqual({ fx: FOCAL, fy: FOCAL, cx: CENTER.x, cy: CENTER.y });

  motion.setTrack.mockClear();
  await call("pointer", { p: { x: 900, y: 400 }, buttons: 1, phase: "down" });
  for (const eye of ["L", "R"] as const) expect(lastParams(eye, "frame")).toBeNull();
  expect(motion.setTrack).toHaveBeenCalled();
});

it("places the tracks at open with a finite distance or none, never Infinity", async () => {
  const { call } = await setup();
  await call("setPid", { dof: "verge", value: 0 });
  await call("setPid", { dof: "verge", value: -0.03 });
  const samples = motion.setTrack.mock.calls.map((c) => c[1] as { distanceMm?: number });
  expect(samples.length).toBeGreaterThan(0);
  for (const sample of samples) if ("distanceMm" in sample) expect(Number.isFinite(sample.distanceMm)).toBe(true);
});

it("opens aimed at the centre of the wide frame", async () => {
  const { state } = await setup();
  expect(state.target).toEqual(CENTER);
  expect(motion.setTrack).toHaveBeenCalled();
  for (const [, sample] of motion.setTrack.mock.calls)
    expect((sample as { direction: unknown }).direction).toEqual({ x: 0, y: 0 });
});

it("reopens on the last aim", async () => {
  const { call, state, reopen } = await setup();
  const p = { x: 1100, y: 600 };
  await call("pointer", { p, buttons: 1, phase: "down" });
  await call("pointer", { p, buttons: 0, phase: "up" });
  await reopen();
  expect(state.target).toEqual(p);
});

it("a drag places both tracks on the raw cursor ray at infinity", async () => {
  const { call } = await setup();
  await call("setPid", { dof: "panX", value: 0.01 });
  motion.setTrack.mockClear();

  await call("pointer", { p: { x: 1100, y: 600 }, buttons: 1, phase: "down" });
  const ray = { x: Math.atan(0.1), y: Math.atan(0.1) };
  const byId = new Map(motion.setTrack.mock.calls.map((c) => [c[0], c[1] as Record<string, unknown>]));
  for (const id of [1, 2]) {
    const sample = byId.get(id)!;
    expect(sample).not.toHaveProperty("distanceMm");
    expect((sample.direction as { x: number }).x).toBeCloseTo(ray.x, 12);
    expect((sample.direction as { y: number }).y).toBeCloseTo(ray.y, 12);
  }
  for (const eye of ["L", "R"] as const) {
    expect(lastParams(eye, "offset")).toEqual({ x: 0, y: 0 });
    expect(lastParams(eye, "distanceMm")).toBe(Infinity);
  }
});

it("a pinned override steers from its DOF state with v_shift split across the eyes", async () => {
  const { call } = await setup();
  motion.setTrack.mockClear();
  await call("pidOverride", { engaged: true, value: { verge: 0.5, panX: 0.01, panY: 0, v_shift: 0.002 } });
  const byId = new Map(motion.setTrack.mock.calls.map((c) => [c[0], c[1] as Record<string, unknown>]));
  const direction = (id: number) => byId.get(id)!.direction as { x: number; y: number };
  expect(byId.get(1)!.distanceMm).toBeCloseTo(200 / 0.25, 9);
  expect(direction(1).x).toBeCloseTo(direction(2).x, 12);
  expect(direction(1).y - direction(2).y).toBeCloseTo(0.004, 12);
  expect(lastParams("L", "offset")).toEqual({ x: 0.01, y: 0.002 });
  expect(lastParams("R", "offset")).toEqual({ x: 0.01, y: -0.002 });
});

it("exposes trigger-sync pairs as one native repeating request", async () => {
  await setup();
  const stop = h.expose!({ cameras: ["L", "R"], pulseUs: 2000, settleUs: 300, minIntervalMs: 25, postExposureMs: 1 });
  expect(motion.expose).toHaveBeenCalledWith({ cameras: ["L", "R"], pulseUs: 2000, afterSettleUs: 300, everyUs: 25_000 });
  const id = motion.expose.mock.results[0]!.value;
  stop();
  expect(motion.cancelExposure).toHaveBeenCalledWith(id);
});

const rangeRefusal = () => Object.assign(new Error("follow refused: Range (L)"), { code: "Range" });

it("follows once the drivers are on when the resting profile refuses the follow", async () => {
  motion.follow.mockImplementationOnce(() => { throw rangeRefusal(); });
  const { telemetry } = await setup();
  expect(motion.follow).toHaveBeenCalledTimes(3);
  expect(motion.follow).toHaveBeenLastCalledWith("R", { track: 2 });
  expect(telemetry.fault).toMatchObject({ kind: "refused", text: "Range" });
});

it("a refused follow stays visible and every drag tries it again", async () => {
  motion.follow.mockImplementation(() => { throw rangeRefusal(); });
  const { call, telemetry } = await setup();
  expect(telemetry.fault).toMatchObject({ kind: "refused", text: "Range" });
  motion.follow.mockReset();
  await call("pointer", { p: { x: 1100, y: 600 }, buttons: 1, phase: "down" });
  expect(motion.follow).toHaveBeenCalledWith("L", { track: 1 });
  expect(motion.follow).toHaveBeenCalledWith("R", { track: 2 });
  motion.follow.mockClear();
  await call("pointer", { p: { x: 1110, y: 600 }, buttons: 1, phase: "move" });
  expect(motion.follow).not.toHaveBeenCalled();
});

it("publishes a planner fault by name", async () => {
  const { telemetry } = await setup();
  motion.emitFault(plannerFault({ kind: "plan", detail: "Unreachable" }));
  await flush();
  await flush();
  expect(telemetry.fault).toMatchObject({ kind: "refused", text: "Unreachable" });
});

it("releases the lease and the bricks on idle", async () => {
  await setup();
  await close!();
  close = null;
  expect(node.owners()).toEqual({ L: null, R: null });
  expect(h.imms.every((i) => i.released)).toBe(true);
});

it("links each fovea to its eye's mirror pose and unlinks it before the graph goes", async () => {
  await setup();
  expect(motion.linkPose.mock.calls).toEqual([
    ["L", nodeId.undistort("L")],
    ["R", nodeId.undistort("R")],
  ]);
  const unlinks = motion.linkPose.mock.results.map((r) => r.value as Mock);
  await close!();
  close = null;
  const ended = applied.mock.calls.findLastIndex(([owner]) => owner === "disparity-scope");
  expect(applied.mock.calls[ended]![1]).toEqual({});
  for (const unlink of unlinks) {
    expect(unlink).toHaveBeenCalledOnce();
    expect(unlink.mock.invocationCallOrder[0]).toBeLessThan(applied.mock.invocationCallOrder[ended]!);
  }
});

it("shows halted while the output is off and the next drag follows the tracks again", async () => {
  const { call, telemetry } = await setup();
  await node.operator(false);
  motion.follow.mockClear();
  await call("pointer", { p: { x: 1100, y: 600 }, buttons: 1, phase: "down" });
  await call("pointer", { p: { x: 1100, y: 600 }, buttons: 0, phase: "up" });
  await flush();
  expect(motion.follow).not.toHaveBeenCalled();
  expect(telemetry.fault).toMatchObject({ kind: "halted", state: "fault", text: "halted" });
  expect(h.poseReady!()).toBe(false);

  await node.operator(true);
  await flush();
  expect(motion.follow).not.toHaveBeenCalled();
  await call("pointer", { p: { x: 1000, y: 500 }, buttons: 1, phase: "down" });
  await flush();
  expect(motion.follow).toHaveBeenCalledWith("L", { track: 1 });
  expect(motion.follow).toHaveBeenCalledWith("R", { track: 2 });
  expect(telemetry.fault).toBeNull();
});

const MATCH_L = nodeId.win("disparity-scope", "match", "L");
const row = (id: string) => graphReport().find((r) => r.id === id);

it("declares the match chain, its workers and the tracker, and leaves nothing behind", async () => {
  await setup();
  expect(row(MATCH_L)!.inputs.map(({ from, port }) => [port, from])).toEqual([
    ["needle", nodeId.scale(nodeId.convert("L"), "scope-needle")],
    ["haystack", nodeId.scale(nodeId.slice("C", "scope-strip"), "match")],
  ]);
  expect(row(nodeId.undistortKcf("C"))).toMatchObject({ kind: "hybrid", inputs: [{ from: nodeId.undistort("C") }] });
  expect(Object.keys(h.workers)).toHaveLength(2);
  await close!();
  close = null;
  expect(graphReport().filter(({ id }) => id !== nodeId.controller())).toEqual([]);
  expect(h.workers).toEqual({});
});

it("steers both crops without declaring the graph again", async () => {
  const { call } = await setup();
  applied.mockClear();
  patched.mockClear();
  await call("pointer", { p: { x: 1100, y: 600 }, buttons: 1, phase: "down" });
  expect(patched.mock.calls.map(([, id]) => id)).toEqual([nodeId.slice("C", "scope-tile"), nodeId.slice("C", "scope-strip")]);
  expect(applied).not.toHaveBeenCalled();
});

it("tells the match workers the ring of a replaced node", async () => {
  await setup();
  const before = { ...h.workers[MATCH_L] };
  const picture = nodeId.convert("L"), { nodes } = applied.mock.calls.find(([owner]) => owner === "disparity-scope")![1];
  const wider = { ...nodes![picture], expose: { ringDepth: 8 } } as never;
  applyGraph("disparity-scope", { nodes: { ...nodes, [picture]: wider }, holds: applied.mock.calls.at(-1)![1].holds });
  expect(h.workers[MATCH_L]!.needle).not.toBe(before.needle);
  expect(h.workers[MATCH_L]!.haystack).toBe(before.haystack);
});

it("swaps the tracker and follows on, re-armed", async () => {
  const { set, telemetry } = await setup();
  set("tracker_enabled", true);
  await settle();
  set("tracker_type", "kcf");
  await settle();
  expect(row(nodeId.undistortKcf("C"))!.kind).toBe("kcf");
  h.tracker.push({ found: true, center: { x: 1100, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, overridden: false });
  await settle();
  await vi.waitFor(() => expect(telemetry.tracker_bbox).toEqual({ x: 0, y: 0, width: 1, height: 1 }));
});

it("opens on the pointer alone when no tracker starts, says so, and takes the next one armed", async () => {
  refused.add("hybrid");
  const { call, set, state, telemetry } = await setup();
  expect(telemetry).toMatchObject({ ready: true, tracker_fault: "no such tracker" });
  const p = { x: 1100, y: 600 };
  await call("pointer", { p, buttons: 1, phase: "down" });
  await call("pointer", { p, buttons: 0, phase: "up" });
  expect(state.target).toEqual(p);
  set("tracker_enabled", true);
  set("tracker_type", "kcf");
  await settle();
  await vi.waitFor(() => expect(telemetry.tracker_fault).toBeNull());
  h.tracker.push({ found: true, center: { x: 1100, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, overridden: false });
  await vi.waitFor(() => expect(telemetry.tracker_bbox).toEqual({ x: 0, y: 0, width: 1, height: 1 }));
});

it("goes back to the running tracker when the other does not start, and to none when neither does", async () => {
  const { set, state, telemetry } = await setup();
  refused.add("kcf");
  set("tracker_type", "kcf");
  await settle();
  expect(row(nodeId.undistortKcf("C"))!.kind).toBe("hybrid");
  expect(state.tracker_type).toBe("hybrid");
  expect(telemetry.tracker_fault).toBeNull();
  refused.add("hybrid");
  set("tracker_type", "kcf");
  await settle();
  expect(row(nodeId.undistortKcf("C"))).toBeUndefined();
  await vi.waitFor(() => expect(telemetry.tracker_fault).toBe("no such tracker"));
});
