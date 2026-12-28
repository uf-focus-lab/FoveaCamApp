// split-tracking: arming an eye starts its native servo and lets it aim the mirror;
// the session shows what the servo reports; a manual steer follows volts; a halt ends
// every run; the lease is released on idle.

import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { Motion } from "core/Motion";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { makeFakeDevice, makeFakeMotion, plannerFault, settle, type FakeMotion } from "./helpers/fake-device";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const h = vi.hoisted(() => ({ triple: {} as unknown, arm: vi.fn(), calibrated: Promise.resolve() }));

vi.mock("core/Tracker", () => ({ tracker: (node: string) => ({ arm: (roi: unknown) => h.arm(node, roi) }) }));
vi.mock("@lib/stereo", () => ({
  deriveFoveaIntrinsics: (_u: unknown, _a: unknown, zoom: number) => ({ f: { x: 1000 * zoom, y: 500 * zoom } }),
}));
vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => h.triple,
  loadMotionCalibration: async () => {
    await h.calibrated;
    return { calibration: { id: "steered" }, dispose: () => {} };
  },
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, stop: async () => {} }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ build: () => {}, stop: async () => {} }),
  rawTripleShot: () => null,
}));

import { graphReport, setGraph, type Description } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import type { Eye } from "@lib/eyes";
import type { ServoResult } from "core/Graph";
import { mirrorNode, servoNode, type ServoParams } from "@modules/split-tracking/graph";
import splitTrackingSession from "@modules/split-tracking/session";
import { nodeId } from "@lib/orchestrator/graph-contract";

let node: MotionNode;
const applied = vi.fn<(owner: string, description: Description) => void>();
/** Node kinds that do not start. */
const refused = new Set<string>();
let motion: FakeMotion;
/** An angle is a hundredth of its volts. */
const PLANNED = {
  volts: ({ x, y }: { x: number; y: number }) => ({ x: x * 100, y: y * 100 }),
  angle: ({ x, y }: { x: number; y: number }) => ({ x: x / 100, y: y / 100 }),
};
let memory: ReturnType<typeof memoryGraph>;
let close: (() => Promise<void>) | null = null;

beforeEach(() => {
  memory = memoryGraph();
  h.arm.mockClear();
  h.calibrated = Promise.resolve();
  applied.mockClear();
  refused.clear();
  setGraph({
    ...memory,
    apply(owner, description) {
      applied(owner, description);
      if (Object.values(description.nodes ?? {}).some(({ kind }) => refused.has(kind))) throw new Error("no such tracker");
      const rows = memory.apply(owner, description);
      for (const [id, { params: given }] of Object.entries(description.nodes ?? {})) params.set(id, given as ServoParams);
      return rows;
    },
    patch(owner, id, given) {
      params.set(id, given as ServoParams);
      return memory.patch(owner, id, given);
    },
  });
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
  h.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    undistort: { calibration: {} },
    magnification: { L: null, R: null },
    zoomOverride: null,
    conv: { V2A: { L: (v: { x: number; y: number }) => ({ x: v.x / 100, y: v.y / 100 }), R: (v: { x: number; y: number }) => v } },
    planned: { L: PLANNED, R: PLANNED },
  };
});

afterEach(async () => {
  await close?.();
  close = null;
  setActiveController(null);
  setMotionNodeForTest(null);
});

/** The params the eye's servo runs with. */
const params = new Map<string, ServoParams>();
const servo = (eye: Eye): ServoParams => params.get(servoNode(eye))!;

async function setup() {
  const session = splitTrackingSession();
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  const client = new Channel(b);
  const telemetry: Record<string, unknown> = {};
  client.on(topic.telemetry("split-tracking"), (patch: Record<string, unknown>) => Object.assign(telemetry, patch));
  session.attach(server);
  session.subscribe(server);
  session.open();
  close = async () => {
    session.releaseResources();
    await session.drained();
  };
  for (let i = 0; i < 10; i++) await flush();
  await settle();
  return {
    telemetry,
    leave: () => close!(),
    async visit() {
      session.subscribe(server);
      session.open();
      for (let i = 0; i < 10; i++) await flush();
      await settle();
    },
    session,
    patch: (set: Record<string, unknown>) => client.request(topic.patch("split-tracking"), { set }),
    call: (cmd: string, arg?: unknown) => client.request(topic.command("split-tracking", cmd), arg),
    params: servo,
    /** What the eye's servo reports of one result. */
    report: (eye: Eye, result: Partial<ServoResult> = {}) => memory.emit(servoNode(eye), {
      run: servo(eye).run, found: true, center: { x: 1100, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, lost: false,
      steering: true, stepped: true, latencyMs: 80, aim: { x: 0.004, y: 0 }, used: 1, skipped: 0,
      errorPx: { x: 100, y: 0 }, correctionRad: { x: 0.1, y: 0 }, ...result,
    }),
  };
}

const drives = (eye: Eye) => motion.linkSetpoint.mock.calls.filter(([e]) => e === eye).map(([, source]) => source);
const ends = (eye: Eye) => motion.linkSetpoint.mock.results.filter((_, i) => motion.linkSetpoint.mock.calls[i]![0] === eye).map((r) => r.value as Mock);

it("starts the eye's own servo on the centre tile and lets it aim, holding the other eye", async () => {
  const { call, params } = await setup();
  expect(node.owners()).toEqual({ L: "split-tracking", R: "split-tracking" });
  expect(motion.setCalibration).toHaveBeenLastCalledWith({ id: "steered" });
  expect(params("L")).toEqual({ gains: { kp: 0.5, ki: 0, kd: 0 }, goal: { x: 1000, y: 500 }, radPerPx: { x: 1 / 1000, y: 1 / 500 } });
  expect(drives("L")).toEqual([]);

  await call("armCenter", { eye: "L" });
  expect(h.arm).toHaveBeenLastCalledWith(nodeId.undistortKcf("L"), { x: 744, y: 244, width: 512, height: 512 });
  expect(params("L")).toMatchObject({ run: 1, from: { x: 0, y: 0 } });
  expect(drives("L")).toEqual([mirrorNode("L")]);
  expect(drives("R")).toEqual([]);
  expect(params("R").run ?? 0).toBe(0);
});

it("turns by the pixel's angle at the fovea's magnification", async () => {
  (h.triple as { magnification: { L: number | null } }).magnification.L = 50;
  const { params } = await setup();
  expect(params("L").radPerPx).toEqual({ x: 1 / 50_000, y: 1 / 25_000 });
});

it("shows what the servo did, and never sends its aims itself", async () => {
  const { call, report, telemetry } = await setup();
  await call("armCenter", { eye: "L" });
  motion.follow.mockClear();
  report("L");
  await vi.waitFor(() => expect(telemetry.servo).toMatchObject({ L: { used: 1, skipped: 0, latencyMs: 80,
    errorPx: { x: 100, y: 0 }, correctionRad: { x: 0.1, y: 0 } } }), { timeout: 2000 });
  expect(telemetry.tracked).toMatchObject({ L: { center: { x: 1100, y: 500 }, found: true }, R: null });
  expect(motion.follow).not.toHaveBeenCalled();
});

it("says that a servo without a wide intrinsic holds", async () => {
  (h.triple as { undistort: unknown }).undistort = null;
  const { call, params, report, telemetry } = await setup();
  expect(params("L").radPerPx).toBeUndefined();
  await call("armCenter", { eye: "L" });
  report("L", { steering: false, stepped: false });
  await flush();
  expect(telemetry.blocked).toMatchObject({ kind: "uncalibrated" });
  expect(telemetry.tracking).toMatchObject({ L: false });
});

it("ends a lost run: the mirror holds and results of it are ignored", async () => {
  const { call, params, report, telemetry } = await setup();
  await call("armCenter", { eye: "L" });
  report("L");
  report("L", { found: false, lost: true, stepped: false });
  await flush();
  expect(telemetry.blocked).toMatchObject({ kind: "lost" });
  expect(telemetry.tracking).toMatchObject({ L: false });
  expect(params("L").run).toBe(0);
  expect(ends("L").at(-1)).toHaveBeenCalledOnce();
  report("L", { run: 1, center: { x: 1, y: 1 } });
  await flush();
  expect(telemetry.tracked).toMatchObject({ L: { center: { x: 1100, y: 500 }, found: false } });
  await call("armCenter", { eye: "L" });
  expect(params("L")).toMatchObject({ run: 2, from: { x: 0.004, y: 0 } });
});

it("a manual steer takes the eye from its servo first, and the next run starts there", async () => {
  const { call, params } = await setup();
  await call("armCenter", { eye: "L" });
  await call("steerEye", { eye: "L", volt: { x: 20, y: -10 } });
  expect(motion.follow).toHaveBeenLastCalledWith("L", { volts: { x: 20, y: -10 } });
  expect(ends("L")[0]!.mock.invocationCallOrder[0]).toBeLessThan(motion.follow.mock.invocationCallOrder.at(-1)!);
  expect(params("L").run).toBe(0);
  await call("armCenter", { eye: "L" });
  expect(params("L")).toMatchObject({ run: 2, from: { x: 0.2, y: -0.1 } });
});

it("shows how far short a pad drag stops, and arms the eye from the edge where it stands", async () => {
  const { call, params, telemetry } = await setup();
  motion.shortfall.mockReturnValue({ L: { x: 20, y: 0 }, R: { x: 0, y: 0 } });
  await call("steerEye", { eye: "L", volt: { x: 80, y: 0 } });
  await flush();
  expect(motion.follow).toHaveBeenLastCalledWith("L", { volts: { x: 80, y: 0 } });
  expect(telemetry.short).toEqual({ L: expect.closeTo(0.2 * 180 / Math.PI, 9), R: null });
  await call("armCenter", { eye: "L" });
  expect(params("L").from).toEqual({ x: expect.closeTo(0.6, 9), y: 0 });
});

it("arms from that edge again when the servo was released before its first step, and from its aim after one", async () => {
  const { call, params, report } = await setup();
  motion.shortfall.mockReturnValue({ L: { x: 20, y: 0 }, R: { x: 0, y: 0 } });
  await call("steerEye", { eye: "L", volt: { x: 80, y: 0 } });
  await call("armCenter", { eye: "L" });
  report("L", { found: false, lost: true, stepped: false });
  expect(params("L").run).toBe(0);
  await call("armCenter", { eye: "L" });
  expect(params("L")).toMatchObject({ run: 2, from: { x: expect.closeTo(0.6, 9), y: 0 } });

  report("L", { aim: { x: 0.5, y: 0 } });
  motion.shortfall.mockReturnValue({ L: { x: 0, y: 0 }, R: { x: 0, y: 0 } });
  report("L", { found: false, lost: true, stepped: false });
  await call("armCenter", { eye: "L" });
  expect(params("L")).toMatchObject({ run: 3, from: { x: 0.5, y: 0 } });
});

it("goes on from its own aim when the tile changes, and from the mirror after a lane fault", async () => {
  const { call, patch, params } = await setup();
  await call("armCenter", { eye: "L" });
  await patch({ "tile.w": 256, "tile.h": 256 });
  expect(params("L").from).toBeUndefined();
  expect(params("L").run).toBeGreaterThan(1);
  motion.emitFault(plannerFault({ kind: "slip", lane: "L" }));
  expect(params("L").resume).toBe(1);
  await patch({ "gains.kp": 0.2 });
  expect(params("L")).toMatchObject({ resume: 1, gains: { kp: 0.2, ki: 0, kd: 0 } });
});

it("shows an aim the planner refused until the next one is taken", async () => {
  const { call, report, telemetry } = await setup();
  await call("armCenter", { eye: "L" });
  report("L", { refused: "Range" });
  await flush();
  expect(telemetry.refused).toEqual({ L: { fault: "Range", detail: null }, R: null });
  report("L");
  await flush();
  expect(telemetry.refused).toEqual({ L: null, R: null });
});

it("marks a refused eye until its next follow is accepted", async () => {
  const { call, telemetry } = await setup();
  motion.follow.mockImplementationOnce(() => {
    throw Object.assign(new Error("refused"), { code: "Range" });
  });
  await call("steerEye", { eye: "L", volt: { x: 20, y: -10 } });
  await flush();
  expect(telemetry.refused).toEqual({ L: { fault: "Range", detail: null }, R: null });
  await call("steerEye", { eye: "L", volt: { x: 1, y: 1 } });
  await flush();
  expect(telemetry.refused).toEqual({ L: null, R: null });
});

it("releases the mirrors on idle", async () => {
  await setup();
  await close!();
  close = null;
  expect(node.owners()).toEqual({ L: null, R: null });
});

it("tracks each fovea's warped picture, and swaps both engines at once", async () => {
  const { call } = await setup();
  const trackers = () => graphReport().filter(({ id }) => id.endsWith("/kcf")).map(({ kind, inputs }) => [kind, inputs[0]!.from]);
  expect(trackers()).toEqual([["hybrid", nodeId.undistort("L")], ["hybrid", nodeId.undistort("R")]]);
  await call("armCenter", { eye: "L" });
  await call("setTrackerType", { type: "kcf" });
  expect(trackers()).toEqual([["kcf", nodeId.undistort("L")], ["kcf", nodeId.undistort("R")]]);
  await close!();
  close = null;
  expect(graphReport().filter(({ id }) => id.startsWith("camera/"))).toEqual([]);
});

it("opens without a tracker that does not start, says so, and takes the next one", async () => {
  refused.add("hybrid");
  const { call, telemetry } = await setup();
  expect(telemetry).toMatchObject({ ready: true, tracker_fault: "no such tracker" });
  await call("steerEye", { eye: "L", volt: { x: 20, y: -10 } });
  expect(motion.follow).toHaveBeenLastCalledWith("L", { volts: { x: 20, y: -10 } });
  await call("setTrackerType", { type: "kcf" });
  await vi.waitFor(() => expect(telemetry.tracker_fault).toBeNull());
  expect(graphReport().filter(({ kind }) => kind === "kcf")).toHaveLength(2);
});

it("goes back to the running tracker when the other does not start, and to none when neither does", async () => {
  const { call, telemetry } = await setup();
  refused.add("kcf");
  await call("armCenter", { eye: "L" });
  await call("setTrackerType", { type: "kcf" });
  expect(graphReport().filter(({ kind }) => kind === "hybrid")).toHaveLength(2);
  expect(telemetry).toMatchObject({ tracker_fault: null, tracking: { L: true, R: false } });
  refused.add("hybrid");
  await call("setTrackerType", { type: "kcf" });
  await vi.waitFor(() => expect(telemetry.tracker_fault).toBe("no such tracker"));
  expect(telemetry).toMatchObject({ tracking: { L: false, R: false } });
});

it("links each fovea to its eye's mirror pose and unlinks it before the graph goes", async () => {
  await setup();
  expect(motion.linkPose.mock.calls).toEqual([
    ["L", nodeId.undistort("L")],
    ["R", nodeId.undistort("R")],
    ["L", servoNode("L")],
    ["R", servoNode("R")],
  ]);
  const unlinks = motion.linkPose.mock.results.map((r) => r.value as Mock);
  await close!();
  close = null;
  const ended = applied.mock.calls.findLastIndex(([owner]) => owner === "split-tracking");
  expect(applied.mock.calls[ended]![1]).toEqual({});
  for (const unlink of unlinks) {
    expect(unlink).toHaveBeenCalledOnce();
    expect(unlink.mock.invocationCallOrder[0]).toBeLessThan(applied.mock.invocationCallOrder[ended]!);
  }
});

it("ends every run while the output is off, and the next drag or arm steers again", async () => {
  const { call, patch, params, telemetry } = await setup();
  await call("armCenter", { eye: "R" });
  await node.operator(false);
  expect(ends("R")[0]).toHaveBeenCalledOnce();
  expect(params("R").run).toBe(0);
  motion.follow.mockClear();
  await call("steerEye", { eye: "L", volt: { x: 5, y: 0 } });
  await call("armCenter", { eye: "R" });
  await flush();
  expect(motion.follow).not.toHaveBeenCalled();
  expect(drives("R")).toHaveLength(1);
  expect(telemetry.blocked).toMatchObject({ kind: "halted", state: "fault", text: "halted" });
  expect(telemetry.tracking).toEqual({ L: false, R: false });

  await node.operator(true);
  await patch({ "tile.w": 200, "tile.h": 200, "gains.kp": 0.2 });
  await flush();
  expect(motion.follow).not.toHaveBeenCalled();
  expect(drives("R")).toHaveLength(1);
  await call("steerEye", { eye: "L", volt: { x: 6, y: 0 } });
  await flush();
  expect(motion.follow).toHaveBeenCalledWith("L", { volts: { x: 6, y: 0 } });
  expect(motion.follow.mock.calls.filter(([eye]) => eye !== "L")).toEqual([]);
  expect(telemetry.blocked).toBeNull();
  await call("armCenter", { eye: "R" });
  expect(drives("R")).toHaveLength(2);
});

it("a drag before the calibration wakes its eye that stood from the opening; the calibration sends it", async () => {
  let loaded!: () => void;
  h.calibrated = new Promise<void>((resolve) => { loaded = resolve; });
  await node.operator(false);
  const { call } = await setup();
  await node.operator(true);
  await call("steerEye", { eye: "L", volt: { x: 5, y: 0 } });
  expect(motion.follow).not.toHaveBeenCalled();
  loaded();
  await settle();
  expect(motion.follow.mock.calls).toEqual([["L", { volts: { x: 5, y: 0 } }]]);
});

it("answers a patch with the value in force: no negative gain, no tile under 16 px", async () => {
  const { patch, params, session } = await setup();
  expect(await patch({ "gains.kp": -1, "tile.w": 3 })).toMatchObject({ set: { "gains.kp": 0, "tile.w": 16 } });
  expect(await patch({ "gains.ki": 1e6 })).toMatchObject({ set: { "gains.ki": 1e6 } });
  expect(params("L").gains).toEqual({ kp: 0, ki: 1e6, kd: 0 });
  await expect(patch({ "gains.kd": NaN })).rejects.toMatchObject({ code: "invalid" });
  expect(session.state).toMatchObject({ gains: { kp: 0, ki: 1e6, kd: 0 }, tile: { w: 16, h: 512 } });
});

it("takes a patch of the gains without a tracker, and starts the next one with it", async () => {
  refused.add("hybrid").add("kcf");
  const { patch, call, params } = await setup();
  await patch({ "gains.kp": 0.3 });
  refused.clear();
  await call("setTrackerType", { type: "kcf" });
  expect(params("L").gains.kp).toBe(0.3);
});

it("re-arms for a new tile only, not for new gains", async () => {
  const { patch, call, params } = await setup();
  await call("armCenter", { eye: "L" });
  const { run } = params("L");
  await patch({ "gains.kp": 0.2 });
  expect(params("L").run).toBe(run);
  await patch({ "tile.w": 256, "tile.h": 256 });
  expect(params("L").run).toBe(run! + 1);
});
