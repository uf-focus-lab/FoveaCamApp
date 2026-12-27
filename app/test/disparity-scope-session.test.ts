// disparity-scope over the motion node: each lane follows its eye's track, which the
// `vergence` node feeds through `mirror-out`. The session only writes that node's
// parameters and reads what it shows; faults surface as telemetry, and the lease is
// released on idle.

import { onTestFinished, afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { Motion } from "core/Motion";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { makeFakeDevice, makeFakeMotion, plannerFault, settle, type FakeMotion } from "./helpers/fake-device";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";
import type { Point2d } from "core/Geometry";
import { distanceToVerge, fixation, vergeToDistance } from "@lib/stereo";
import { VERGE_MIN_DISTANCE_MM } from "@lib/vergence/tuning";
import { ZERO_DOF } from "@modules/disparity-scope/steering";
import { DEFAULT_TUNING, disparity } from "@modules/disparity-scope/contract";

const h = vi.hoisted(() => ({
  tracker: { arm: vi.fn(), override: vi.fn(), releaseOverride: vi.fn() },
  triple: {} as unknown,
  expose: null as ((request: unknown) => () => void) | null,
  poseReady: null as null | (() => boolean),
  ends: [] as string[],
}));

vi.mock("core/Tracker", () => ({ tracker: () => h.tracker }));
vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => h.triple,
  loadMotionCalibration: async () => ({
    calibration: { id: "steered", geometry: { baselineMm: 1 } },
    dispose: () => {},
  }),
}));
vi.mock("@orchestrator/store-hub", () => ({ read: async () => ({}) }));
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
      stop: async () => { h.ends.push("triggers"); },
    };
  },
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, stop: async () => { h.ends.push("recording"); } }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ build: () => {}, stop: async () => { h.ends.push("capture"); } }),
  rawTripleShot: () => null,
}));

import { applyGraph, graphReport, setGraph, type Description } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import disparityScopeSession from "@modules/disparity-scope/session";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { MIRROR, VERGENCE, type CropParams, type VergenceParams } from "@modules/disparity-scope/graph";

const FOCAL = 1000;
const CENTER = { x: 1000, y: 500 };

let node: MotionNode;
/** Node kinds that do not start. */
const refused = new Set<string>();
let motion: FakeMotion;
let memory: ReturnType<typeof memoryGraph>;
let close: (() => Promise<void>) | null = null;

const applied = vi.fn<(owner: string, description: Description) => void>();
const patched = vi.fn<(owner: string, id: string, params: object) => void>();

beforeEach(() => {
  memory = memoryGraph();
  applied.mockClear();
  patched.mockClear();
  refused.clear();
  setGraph({
    ...memory,
    apply(owner, description) {
      applied(owner, description);
      if (Object.values(description.nodes ?? {}).some(({ kind }) => refused.has(kind))) throw new Error("no such tracker");
      return memory.apply(owner, description);
    },
    patch(owner, id, params) {
      patched(owner, id, params);
      return memory.patch(owner, id, params);
    },
  });
  for (const fn of Object.values(h.tracker)) fn.mockClear();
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
    session,
    patch: (set: object) => client.request(topic.patch("disparity-scope"), { set }),
    telemetry,
    state,
    reopen: async (between = () => {}) => {
      await close!();
      between();
      session.subscribe(server);
      for (let i = 0; i < 10; i++) await flush();
      await settle();
    },
    call: (cmd: string, arg?: unknown) => client.request(topic.command("disparity-scope", cmd), arg),
    set: (key: string, value: unknown) => client.emit(topic.setState("disparity-scope"), { key, value }),
  };
}

/** What the `vergence` node runs on: the newest declaration or patch. */
const params = (): VergenceParams => {
  const patches = patched.mock.calls.map((c, i) => ({ at: patched.mock.invocationCallOrder[i]!, id: c[1], params: c[2] }));
  const declared = applied.mock.calls.map(([, d], i) => ({ at: applied.mock.invocationCallOrder[i]!, id: VERGENCE, params: d.nodes?.[VERGENCE]?.params }));
  return [...patches, ...declared].filter((c) => c.id === VERGENCE && c.params).sort((a, b) => a.at - b.at).at(-1)!.params as VergenceParams;
};

let pairs = 0, results = 0;
/** The node shows a pair, or with `track` a tracker result. */
const EYE = { place: { x: 0, y: 0 }, named: 2, counted: 1, turn: { x: 0, y: 0 }, lagMs: 40, spread: { x: 0, y: 0 }, pictures: 1, matches: 2 };
function show(change: { verdict?: string; settled?: boolean; repeating?: boolean; error?: object; dof?: object; target?: Point2d; track?: object; set?: number } = {}) {
  const { set, follow } = params();
  if (change.track) results++;
  else pairs++;
  memory.emit(VERGENCE, {
    set: set!.n, dof: ZERO_DOF, target: { x: 0, y: 0 }, verdict: "stepped", clear: true, settled: false, repeating: false, pairs, scores: { L: 0.9, R: 0.9 },
    eyes: { L: EYE, R: EYE },
    error: ZERO_DOF, ...change,
    track: { follow, results, tracking: false, lost: false, bbox: null, ...change.track },
  });
}
const BBOX = { x: 0, y: 0, width: 1, height: 1 };
const seen = (target: Point2d) => show({ target, track: { tracking: true, bbox: BBOX } });

it("calibrates with the session baseline and points each lane at its eye's track", async () => {
  await setup();
  expect(node.owners()).toEqual({ L: "disparity-scope", R: "disparity-scope" });
  expect(motion.setCalibration).toHaveBeenLastCalledWith({ id: "steered", geometry: { baselineMm: 200 } });
  expect(motion.follow).toHaveBeenCalledWith("L", { track: 1 });
  expect(motion.follow).toHaveBeenCalledWith("R", { track: 2 });
  expect(motion.linkTrack.mock.calls).toEqual([[1, MIRROR.L], [2, MIRROR.R]]);
  // They stand still on the target until the node's first result.
  expect(motion.setTrack.mock.calls.map(([id, track]) => [id, track.direction])).toEqual([[1, { x: 0, y: 0 }], [2, { x: 0, y: 0 }]]);
});

it("gives the law the operator's tuning, the lens and the limits", async () => {
  const { set } = await setup();
  const tuning = { ...disparity.state.tuning, pan: 0.2, depth: 0.3, v_shift: 0.4, min_score: 0.25 };
  set("tuning", tuning);
  await settle();
  expect(params()).toMatchObject({
    lens: { focal: { x: FOCAL, y: FOCAL }, center: CENTER }, baselineMm: 200,
    share: { pan: 0.2, verge: 0.3, v_shift: 0.4 }, minScore: 0.25,
  });
});

it("asks the node to follow only while the tracker is armed", async () => {
  const { call, set, telemetry } = await setup();
  expect(params().follow).toBe(0);
  set("tracker_enabled", true);
  await settle();
  const run = params().follow!;
  expect(run).toBeGreaterThan(0);
  expect(h.tracker.arm).toHaveBeenCalledOnce();
  seen({ x: 1100, y: 500 });
  await vi.waitFor(() => expect(telemetry.aim).toEqual({ x: 1100, y: 500 }));

  await call("pointer", { p: { x: 900, y: 400 }, buttons: 1, phase: "down" });
  expect(params()).toMatchObject({ follow: 0, hold: true });
  expect(h.tracker.override).toHaveBeenLastCalledWith({ x: 900, y: 400 });
  await call("pointer", { p: { x: 900, y: 400 }, buttons: 0, phase: "up" });
  expect(params().follow).toBeGreaterThan(run);
  expect(params().hold).toBe(false);
  expect(h.tracker.releaseOverride).toHaveBeenCalledOnce();
});

it("the crops follow the tracked object in their nodes, and stay on the last target after it", async () => {
  const { set, telemetry } = await setup();
  const crops = () => ["scope-tile", "scope-strip"].map((crop) =>
    patched.mock.calls.filter(([, id]) => id === nodeId.slice("C", crop)).map(([,, p]) => p as CropParams));
  set("tracker_enabled", true);
  await settle();
  const armed = crops();
  for (const steps of armed) expect(steps.at(-1)!.track).toMatchObject({ follow: params().follow });
  expect(armed[1]!.at(-1)!.track!.width).toBeGreaterThan(armed[0]!.at(-1)!.track!.width);
  for (const x of [1100, 1120, 1140]) seen({ x, y: 500 });
  await vi.waitFor(() => expect(telemetry.aim).toEqual({ x: 1140, y: 500 }));
  expect(crops().map((steps) => steps.length)).toEqual(armed.map((steps) => steps.length));
  show({ target: { x: 1140, y: 500 }, track: { lost: true } });
  await vi.waitFor(() => expect(telemetry.tracker_lost).toBe(true));
  for (const steps of crops()) {
    const { rect, track } = steps.at(-1)!;
    expect(track).toBeUndefined();
    expect(rect.x + rect.width / 2).toBeCloseTo(1140);
  }
});

it("a lost object leaves the eyes on the last target until armed again", async () => {
  const { set, telemetry } = await setup();
  set("tracker_enabled", true);
  await settle();
  seen({ x: 1100, y: 500 });
  await vi.waitFor(() => expect(telemetry.tracker_bbox).toEqual(BBOX));
  show({ target: { x: 1100, y: 500 }, track: { lost: true } });
  await vi.waitFor(() => expect(telemetry).toMatchObject({ tracker_bbox: null, tracker_lost: true }));
  expect(params().follow).toBe(0);
  expect(telemetry.aim).toEqual({ x: 1100, y: 500 });
});

it("a tracker that goes silent counts as lost", async () => {
  const { set, telemetry } = await setup();
  set("tracker_enabled", true);
  await settle();
  seen({ x: 1100, y: 500 });
  await vi.waitFor(() => expect(telemetry.tracker_lost).toBe(true), 2000);
  expect(params().follow).toBe(0);
});

it("reopens where the loop stood, a hold still on, with the operator's verge", async () => {
  const { call, telemetry, reopen } = await setup();
  await call("setPid", { dof: "verge", value: 0.2 });
  show({ dof: { ...ZERO_DOF, verge: 0.2, panX: 0.01 } });
  applied.mockClear();
  motion.setTrack.mockClear();
  await reopen();
  const opened = applied.mock.calls.find(([, d]) => d.nodes?.[VERGENCE])![1].nodes![VERGENCE]!.params as VergenceParams;
  expect(opened).toMatchObject({ hold: true, set: { point: telemetry.aim, dof: { ...ZERO_DOF, verge: 0.2, panX: 0.01 } } });
  await vi.waitFor(() => expect(telemetry.vergence_paused).toBe(true));
  // Both eyes are sent to that pan and that distance, not to the aim at infinity.
  expect(new Set(motion.setTrack.mock.calls.map(([id]) => id))).toEqual(new Set([1, 2]));
  for (const [, track] of motion.setTrack.mock.calls)
    expect(track).toMatchObject({ direction: { x: 0.01, y: 0 }, ...fixation(vergeToDistance(0.2, 200)) });
  await call("pointer", { p: CENTER, buttons: 1, phase: "down" });
  await call("pointer", { p: CENTER, buttons: 0, phase: "up" });
  expect(params().set!.dof).toMatchObject({ verge: 0.2 });
});

it("reopens within the limits of a baseline that changed, a hold still on", async () => {
  const { call, reopen } = await setup();
  await call("setPid", { dof: "verge", value: 0.9 });
  (h.triple as { baselineMm: number }).baselineMm = 40;
  applied.mockClear();
  await reopen();
  const opened = applied.mock.calls.find(([, d]) => d.nodes?.[VERGENCE])![1].nodes![VERGENCE]!.params as VergenceParams;
  const nearest = distanceToVerge(VERGE_MIN_DISTANCE_MM, 40);
  expect(nearest).toBeLessThan(0.9);
  expect(opened).toMatchObject({ hold: true, set: { dof: { verge: nearest } } });
});

it("reopens on the operator's verge when the window went during a drag", async () => {
  const { call, reopen } = await setup();
  await call("setPid", { dof: "verge", value: 0.2 });
  await call("pointer", { p: CENTER, buttons: 1, phase: "down" });
  expect(params().set!.dof).toEqual(ZERO_DOF);
  applied.mockClear();
  await reopen();
  expect((applied.mock.calls.find(([, d]) => d.nodes?.[VERGENCE])![1].nodes![VERGENCE]!.params as VergenceParams).set!.dof).toMatchObject({ verge: 0.2 });
});

it("reopens on the object it followed, or where someone pointed since", async () => {
  const { call, set, state, telemetry, reopen, session } = await setup();
  const opened = () => (applied.mock.calls.findLast(([, d]) => d.nodes?.[VERGENCE] && d.nodes[VERGENCE].params)![1].nodes![VERGENCE]!.params as VergenceParams);
  await call("pointer", { p: { x: 50, y: 60 }, buttons: 1, phase: "down" });
  await call("pointer", { p: { x: 50, y: 60 }, buttons: 0, phase: "up" });
  set("tracker_enabled", true);
  await settle();
  seen({ x: 1100, y: 500 });
  await vi.waitFor(() => expect(telemetry.aim).toEqual({ x: 1100, y: 500 }));
  expect(state.target).toEqual({ x: 50, y: 60 });
  set("tracker_enabled", false);
  await settle();
  await reopen();
  expect(opened().set!.point).toEqual({ x: 1100, y: 500 });
  expect(telemetry.aim).toEqual({ x: 1100, y: 500 });
  await call("setPid", { dof: "verge", value: 0.2 });
  show({ dof: { ...ZERO_DOF, verge: 0.3, panX: 0.01 } });
  await reopen(() => void session.agentPatchState({ target: { x: 700, y: 300 } }, (session.agentSnapshot() as { revision: number }).revision));
  expect(opened()).toMatchObject({ hold: false, set: { point: { x: 700, y: 300 }, dof: { ...ZERO_DOF, verge: 0.2 } } });
  await reopen(() => void session.agentPatchState({ target: { x: -9, y: 1e6 } }, (session.agentSnapshot() as { revision: number }).revision));
  expect(opened().set!.point).toEqual({ x: 0, y: 2 * CENTER.y });
});

it("points no further than the edge of the wide frame", async () => {
  const { call, patch, state, telemetry } = await setup();
  const edge = { x: 2 * CENTER.x, y: 0 };
  expect(await patch({ target: { x: 1e6, y: -5 } })).toMatchObject({ set: { target: edge } });
  expect(telemetry.aim).toEqual(edge);
  await call("pointer", { p: { x: -3, y: 1e6 }, buttons: 1, phase: "down" });
  expect(params().set!.point).toEqual({ x: 0, y: 2 * CENTER.y });
  expect(state.target).toEqual({ x: 0, y: 2 * CENTER.y });
});

it("takes a patch of the target as a click there, and as one more point of a drag", async () => {
  const { call, patch, set, telemetry } = await setup();
  set("tracker_enabled", true);
  await settle();
  const run = params().follow!, p = { x: 700, y: 300 };
  await patch({ target: p });
  expect(telemetry.aim).toEqual(p);
  expect(params()).toMatchObject({ hold: false, set: { point: p } });
  expect(params().follow).toBeGreaterThan(run);
  expect(h.tracker.override).toHaveBeenLastCalledWith(p);
  await patch({ target: null });
  expect(telemetry.aim).toEqual(CENTER);
  h.tracker.releaseOverride.mockClear();
  await call("pointer", { p, buttons: 1, phase: "down" });
  await patch({ target: { x: 710, y: 300 } });
  expect(params()).toMatchObject({ follow: 0, hold: true });
  expect(h.tracker.releaseOverride).not.toHaveBeenCalled();
});

it("reopens at rest when the loop had timed out", async () => {
  const { set, reopen } = await setup();
  set("tuning", { ...disparity.state.tuning, timeout: 150 });
  await vi.waitFor(() => expect(params().hold).toBe(true));
  applied.mockClear();
  await reopen();
  expect((applied.mock.calls.find(([, d]) => d.nodes?.[VERGENCE])![1].nodes![VERGENCE]!.params as VergenceParams).hold).toBe(true);
});

it("answers a tuning patch with the values in force, and changes no other", async () => {
  const { patch, call, session } = await setup();
  expect(await patch({ "tuning.pan": 5, "tuning.expand_x": 0 })).toMatchObject({ set: { "tuning.pan": 0.6, "tuning.expand_x": 1 } });
  await patch({ "tuning.timeout": -7 });
  expect(session.state.tuning).toEqual({ ...disparity.state.tuning, pan: 0.6, expand_x: 1, timeout: -1 });
  await settle();
  expect(params().share).toMatchObject({ pan: 0.6 });
  await call("resetTuning");
  expect(session.state.tuning).toEqual(disparity.state.tuning);
});

it("opens aimed at the centre of the wide frame", async () => {
  const { telemetry } = await setup();
  expect(telemetry.aim).toEqual(CENTER);
  const opened = applied.mock.calls.find(([, d]) => d.nodes?.[VERGENCE])![1].nodes![VERGENCE]!.params as VergenceParams;
  expect(opened.set).toMatchObject({ point: CENTER, dof: ZERO_DOF });
});

it("reopens on the last aim", async () => {
  const { call, reopen, telemetry } = await setup();
  const p = { x: 1100, y: 600 };
  await call("pointer", { p, buttons: 1, phase: "down" });
  await call("pointer", { p, buttons: 0, phase: "up" });
  applied.mockClear();
  await reopen();
  expect(telemetry.aim).toEqual(p);
  const opened = applied.mock.calls.find(([, d]) => d.nodes?.[VERGENCE])![1].nodes![VERGENCE]!.params as VergenceParams;
  expect(opened.set).toMatchObject({ point: p });
});

it("finishes its files while the triggers still run, and takes no call once closed", async () => {
  const { call, state, reopen } = await setup();
  await call("pidOverride", { value: { ...ZERO_DOF, verge: 0.1 } });
  expect(state.pidOverride).toMatchObject({ engaged: true });
  h.ends = [];
  await close!();
  expect(h.ends).toEqual(["capture", "recording", "triggers"]);
  await expect(call("reset_vergence")).rejects.toThrow("disparity-scope is not open");
  await reopen();
  expect(state.pidOverride).toEqual({ engaged: false, value: null });
});

it("a drag puts both eyes on the raw cursor ray, parallel, and later moves keep that pose", async () => {
  const { call } = await setup();
  await call("setPid", { dof: "panX", value: 0.01 });
  expect(params().set!.dof).toEqual({ panX: 0.01 });
  const { n } = params().set!;
  await call("pointer", { p: { x: 1100, y: 600 }, buttons: 1, phase: "down" });
  expect(params()).toMatchObject({ hold: true, set: { n: n + 1, point: { x: 1100, y: 600 }, dof: ZERO_DOF } });
  await call("pointer", { p: { x: 1110, y: 600 }, buttons: 1, phase: "move" });
  expect(params().set).toEqual({ n: n + 2, point: { x: 1110, y: 600 }, dof: undefined });
});

it("a released drag takes up the operator's last Verge", async () => {
  const { call } = await setup();
  const drag = async () => {
    for (const phase of ["down", "move"] as const) await call("pointer", { p: { x: 1100, y: 600 }, buttons: 1, phase });
    const { n } = params().set!;
    await call("pointer", { p: { x: 1100, y: 600 }, buttons: 0, phase: "up" });
    return params().set!.n === n ? "as dragged" : params().set!.dof;
  };
  expect(await drag()).toBe("as dragged");
  await call("setPid", { dof: "verge", value: 0.3 });
  expect(await drag()).toEqual({ verge: 0.3 });
  expect(await drag()).toEqual({ verge: 0.3 });
  await call("reset_vergence", undefined);
  expect(await drag()).toBe("as dragged");
});

it("a pinned override writes its quantities and holds the law until released", async () => {
  const { call } = await setup();
  const value = { verge: 0.5, panX: 0.01, panY: 0, v_shift: 0.002 };
  await call("pidOverride", { value });
  expect(params()).toMatchObject({ hold: true, set: { dof: value } });
  await call("pidOverride", { release: true });
  expect(params().hold).toBe(false);
});

it("ignores what the node showed before the operator's last write", async () => {
  const { call, telemetry } = await setup();
  const { n } = params().set!;
  await call("setPid", { dof: "verge", value: 0.4 });
  expect(params().set!.dof).toEqual({ verge: 0.4 });
  show({ set: n, dof: { ...ZERO_DOF, verge: 0.1 } });
  await vi.waitFor(() => expect(telemetry.pids).toMatchObject({ verge: 0.4 }));
  show({ dof: { ...ZERO_DOF, verge: 0.41 } });
  await vi.waitFor(() => expect(telemetry.pids).toMatchObject({ verge: 0.41 }));
});

it("calls the loop locked only once it has settled", async () => {
  const { telemetry } = await setup();
  const says = async (change: Parameters<typeof show>[0], lock: string, status: string) => {
    show(change);
    await vi.waitFor(() => expect(telemetry).toMatchObject({ vergence_lock: lock, status }));
  };
  expect(telemetry.vergence_lock).toBeNull();
  await says({}, "hunting", "hunting");
  await says({ settled: true }, "locked", "locked");
  await says({ verdict: "confirming" }, "hunting", "hunting");
  await says({ verdict: "ambiguous" }, "ambiguous", "ambiguous");
  await says({ verdict: "low score" }, "low-score", "low score");
  await says({ verdict: "not following" }, "not-following", "mirrors not following");
  await says({ settled: true }, "locked", "locked");
  await vi.waitFor(() => expect(telemetry.vergence_lock).toBe("stale"), 2000); // no more pairs
});

it("the timeout runs from the last step that brought the target nearer", async () => {
  const { telemetry, set } = await setup();
  set("tuning", { ...disparity.state.tuning, timeout: 300 });
  await settle();
  const error = (panX: number) => ({ panX, panY: 0, verge: 0, v_shift: 0 });
  const start = performance.now();
  let passed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => start + passed);
  onTestFinished(() => clock.mockRestore());
  show({ error: error(0.02), repeating: true });
  await settle();
  expect(telemetry.vergence_repeating).toBe(true);
  expect(telemetry.vergence_eyes).toEqual({ L: EYE, R: EYE });
  for (let i = 1; i <= 12; i++) {
    passed += 250;
    show({ error: error(0.02 * 0.8 ** i) });
    await settle();
    expect(telemetry.status).not.toBe("frozen");
  }
  expect(params().hold ?? false).toBe(false);
  passed += 350;
  show({ error: error(0.02) });
  await vi.waitFor(() => expect(telemetry.status).toBe("frozen"));
  expect(params().hold).toBe(true);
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

it("does not follow once the drivers are on when the output went off and on meanwhile", async () => {
  motion.follow.mockImplementationOnce(() => {
    void node.operator(false);
    void node.operator(true);
    throw rangeRefusal();
  });
  const { call } = await setup();
  await vi.waitFor(() => expect(node.driving).toBe(true), { timeout: 2_000 });
  await flush();
  expect(motion.follow).toHaveBeenCalledOnce();
  await call("pointer", { p: { x: 1100, y: 600 }, buttons: 1, phase: "down" });
  expect(motion.follow).toHaveBeenLastCalledWith("R", { track: 2 });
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

it("releases the lease and the tracks on idle", async () => {
  await setup();
  await close!();
  close = null;
  expect(node.owners()).toEqual({ L: null, R: null });
  for (const link of motion.linkTrack.mock.results) expect(link.value as Mock).toHaveBeenCalled();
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

it("a refused patch ends no halt, though undoing it turns the tracker on again", async () => {
  const { session, set, patch, telemetry } = await setup();
  set("tracker_enabled", true);
  await flush();
  await node.operator(false);
  await node.operator(true);
  await flush();
  session.onState((key, value) => { if (key === "tracker_enabled" && !value) throw new Error("no"); });
  h.tracker.arm.mockClear();
  motion.follow.mockClear();
  await expect(patch({ tracker_enabled: false })).rejects.toMatchObject({ code: "refused" });
  await flush();
  expect(h.tracker.arm).toHaveBeenCalled();
  expect(motion.follow).not.toHaveBeenCalled();
  await patch({ tracker_enabled: true });
  expect(motion.follow).toHaveBeenCalledWith("L", { track: 1 });
  expect(telemetry.fault ?? null).toBeNull();
});

const MATCH_L = nodeId.win("disparity-scope", "match", "L");
const row = (id: string) => graphReport().find((r) => r.id === id);

it("declares the match chain and the tracker, and leaves nothing behind", async () => {
  await setup();
  expect(row(MATCH_L)!.inputs.map(({ from }) => from)).toEqual([
    nodeId.scale(nodeId.convert("L"), "scope-needle"),
    nodeId.scale(nodeId.slice("C", "scope-strip"), "match"),
  ]);
  expect(row(nodeId.undistortKcf("C"))).toMatchObject({ kind: "hybrid", inputs: [{ from: nodeId.undistort("C") }] });
  await close!();
  close = null;
  expect(graphReport().filter(({ id }) => id !== nodeId.controller())).toEqual([]);
});

it("steers both crops without declaring the graph again", async () => {
  const { call } = await setup();
  applied.mockClear();
  patched.mockClear();
  await call("pointer", { p: { x: 1100, y: 600 }, buttons: 1, phase: "down" });
  expect(patched.mock.calls.map(([, id]) => id)).toEqual([nodeId.slice("C", "scope-tile"), nodeId.slice("C", "scope-strip"), VERGENCE]);
  expect(applied).not.toHaveBeenCalled();
});

it("swaps the tracker and follows on, re-armed", async () => {
  const { set, telemetry } = await setup();
  set("tracker_enabled", true);
  await settle();
  set("tracker_type", "kcf");
  await settle();
  expect(row(nodeId.undistortKcf("C"))!.kind).toBe("kcf");
  seen({ x: 1100, y: 500 });
  await settle();
  await vi.waitFor(() => expect(telemetry.tracker_bbox).toEqual({ x: 0, y: 0, width: 1, height: 1 }));
});

it("opens on the pointer alone when no tracker starts, says so, and takes the next one armed", async () => {
  refused.add("hybrid");
  const { call, set, telemetry } = await setup();
  expect(telemetry).toMatchObject({ ready: true, tracker_fault: "no such tracker" });
  const p = { x: 1100, y: 600 };
  await call("pointer", { p, buttons: 1, phase: "down" });
  await call("pointer", { p, buttons: 0, phase: "up" });
  expect(telemetry.aim).toEqual(p);
  set("tracker_enabled", true);
  set("tracker_type", "kcf");
  await settle();
  await vi.waitFor(() => expect(telemetry.tracker_fault).toBeNull());
  seen({ x: 1100, y: 500 });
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

it("resets no tuning a peer controls one value of, and still runs its commands", async () => {
  const { session, call } = await setup();
  const stop = new AbortController(), paths = Object.keys(DEFAULT_TUNING).map((key) => `tuning.${key}`);
  const claim = (session.invokeCommand("claim", { paths }, { by: { kind: "peer", name: "strip" }, signal: stop.signal, progress() {} }) as Promise<unknown>).catch(() => {});
  await expect(call("resetTuning")).rejects.toMatchObject({ code: "refused", message: expect.stringMatching(/^tuning\.\w+ is controlled by strip$/) });
  await call("setPid", { dof: "verge", value: 0.1 });
  expect(params()).toMatchObject({ hold: true, set: { dof: { verge: 0.1 } } });
  stop.abort();
  await claim;
  await call("resetTuning");
});
