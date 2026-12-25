// split-tracking: each tracked result steps that eye's own angle and follows it
// through the motion node once the steering calibration has landed; a manual
// steer follows volts; the lease is released on idle.

import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { Motion } from "core/Motion";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { makeFakeDevice, makeFakeMotion, settle, type FakeMotion } from "./helpers/fake-device";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

type Result = { found: boolean; center: { x: number; y: number } | null; bbox: unknown; overridden: boolean; deviceTimestamp?: bigint };

const h = vi.hoisted(() => {
  const trackers: Record<string, { push: (r: unknown) => void; end: () => void }> = {};
  function tracker(node: string) {
    const queue: unknown[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    const t = {
      arm: () => {},
      async *[Symbol.asyncIterator]() {
        while (!closed) {
          if (queue.length) yield queue.shift();
          else await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    };
    trackers[node] = {
      end: () => {
        closed = true;
        wake?.();
      },
      push: (r) => {
        queue.push(r);
        wake?.();
      },
    };
    return t;
  }
  return { triple: {} as unknown, trackers, tracker };
});

vi.mock("core/Tracker", () => ({ tracker: h.tracker }));
vi.mock("@lib/stereo", () => ({
  deriveFoveaIntrinsics: (_u: unknown, _a: unknown, zoom: number) => ({ f: { x: 1000 * zoom, y: 500 * zoom } }),
}));
vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => h.triple,
  loadMotionCalibration: async () => ({ calibration: { id: "steered" }, dispose: () => {} }),
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, stop: async () => {} }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ build: () => {}, stop: async () => {} }),
  rawTripleShot: () => null,
}));

import { graphReport, memoryGraph, setGraph, type Description } from "@orchestrator/graph";
import splitTrackingSession from "@modules/split-tracking/session";
import { nodeId } from "@lib/orchestrator/graph-contract";

let node: MotionNode;
const applied = vi.fn<(owner: string, description: Description) => void>();
/** Node kinds that do not start. */
const refused = new Set<string>();
let motion: FakeMotion;
let close: (() => Promise<void>) | null = null;

beforeEach(() => {
  const memory = memoryGraph();
  applied.mockClear();
  refused.clear();
  setGraph({
    ...memory,
    apply(owner, description) {
      applied(owner, description);
      if (Object.values(description.nodes ?? {}).some(({ kind }) => refused.has(kind))) throw new Error("no such tracker");
      const rows = memory.apply(owner, description);
      const live = new Set(memory.report().map(({ id }) => id));
      for (const [id, tracker] of Object.entries(h.trackers)) if (!live.has(id)) tracker.end();
      return rows;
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
  };
});

afterEach(async () => {
  await close?.();
  close = null;
  setActiveController(null);
  setMotionNodeForTest(null);
});

async function setup() {
  const session = splitTrackingSession();
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  const client = new Channel(b);
  const telemetry: Record<string, unknown> = {};
  client.on(topic.telemetry("split-tracking"), (patch: Record<string, unknown>) => Object.assign(telemetry, patch));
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
    call: (cmd: string, arg?: unknown) => client.request(topic.command("split-tracking", cmd), arg),
    track: (eye: "L" | "R", r: Result) => h.trackers[nodeId.undistortKcf(eye)]!.push({ deviceTimestamp: 1_000_000n, ...r }),
  };
}

function atRest() {
  const eye = { d: { x: 0, y: 0 }, volts: { x: 0, y: 0 }, angles: { x: 0, y: 0 }, rate: { x: 0, y: 0 }, held: true,
    mirror: { d: { x: 0, y: 0 }, volts: { x: 0, y: 0 }, angles: { x: 0, y: 0 }, rate: { x: 0, y: 0 } } };
  return { controllerUs: 0, left: eye, right: eye } as never;
}

it("takes no step on a result whose exposure has no mirror pose, and counts it", async () => {
  const { call, track, telemetry } = await setup();
  await call("armCenter", { eye: "L" });
  motion.follow.mockClear();
  motion.setPose(null);
  track("L", { found: true, center: { x: 1100, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, overridden: false });
  await flush();
  await flush();
  expect(motion.follow.mock.calls.filter(([eye]) => eye === "L")).toEqual([]);
  motion.setPose(atRest());
  track("L", { found: true, center: { x: 1100, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, overridden: false });
  await flush();
  await flush();
  expect(motion.follow.mock.calls.filter(([eye]) => eye === "L")).toHaveLength(1);
  await vi.waitFor(() => expect(telemetry.servo).toMatchObject({ L: { used: 1, skipped: 1,
    errorPx: { x: 100, y: 0 }, correctionRad: { x: expect.any(Number), y: 0 } } }), { timeout: 2000 });
});

it("steps the tracked eye's angle and follows it, holding the other eye", async () => {
  const { call, track } = await setup();
  expect(node.owners()).toEqual({ L: "split-tracking", R: "split-tracking" });
  expect(motion.setCalibration).toHaveBeenLastCalledWith({ id: "steered" });

  await call("armCenter", { eye: "L" });
  motion.setPose(atRest());
  track("L", { found: true, center: { x: 1100, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, overridden: false });
  await flush();
  await flush();

  const calls = motion.follow.mock.calls.filter(([eye]) => eye === "L");
  expect(calls.length).toBeGreaterThan(0);
  const [, target] = calls.at(-1)!;
  const angles = (target as { angles: { x: number; y: number } }).angles;
  expect(angles.x).toBeGreaterThan(0);
  expect(angles.x).toBeLessThanOrEqual(0.005);
  expect(angles.y).toBe(0);
  expect(motion.follow.mock.calls.filter(([eye]) => eye === "R")).toEqual([["R", { volts: { x: 0, y: 0 } }]]);
});

it("scales the pixel error by the fovea magnification", async () => {
  (h.triple as { magnification: { L: number | null } }).magnification.L = 50;
  const { call, track } = await setup();
  await call("armCenter", { eye: "L" });
  motion.setPose(atRest());
  track("L", { found: true, center: { x: 1100, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, overridden: false });
  await flush();
  await flush();
  const [, target] = motion.follow.mock.calls.filter(([eye]) => eye === "L").at(-1)!;
  expect((target as { angles: { x: number } }).angles.x).toBeCloseTo(0.5 * (100 / 50_000), 9);
});

it("a manual steer follows volts and reseeds the eye's angle from them", async () => {
  const { call, track } = await setup();
  await call("steerEye", { eye: "L", volt: { x: 20, y: -10 } });
  expect(motion.follow).toHaveBeenLastCalledWith("L", { volts: { x: 20, y: -10 } });

  await call("armCenter", { eye: "L" });
  const steered = { d: { x: 0, y: 0 }, volts: { x: 20, y: -10 }, angles: null, rate: { x: 0, y: 0 }, held: true, mirror: null };
  motion.setPose({ controllerUs: 0, left: steered, right: null } as never);
  track("L", { found: true, center: { x: 1000, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, overridden: false });
  await flush();
  await flush();
  expect(motion.follow).toHaveBeenLastCalledWith("L", { angles: { x: 0.2, y: -0.1 } });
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

it("shows halted while the output is off and the next drag steers again", async () => {
  const { call, track, telemetry } = await setup();
  await call("armCenter", { eye: "R" });
  await node.operator(false);
  motion.follow.mockClear();
  motion.setPose(atRest());
  track("R", { found: true, center: { x: 1100, y: 500 }, bbox: { x: 0, y: 0, width: 1, height: 1 }, overridden: false });
  await call("steerEye", { eye: "L", volt: { x: 5, y: 0 } });
  await flush();
  expect(motion.follow).not.toHaveBeenCalled();
  expect(telemetry.blocked).toMatchObject({ kind: "halted", state: "fault", text: "halted" });
  expect(telemetry.tracking).toEqual({ L: false, R: false });

  await node.operator(true);
  await flush();
  expect(motion.follow).not.toHaveBeenCalled();
  await call("steerEye", { eye: "L", volt: { x: 6, y: 0 } });
  await flush();
  expect(motion.follow).toHaveBeenCalledWith("L", { volts: { x: 6, y: 0 } });
  expect(telemetry.blocked).toBeNull();
});
