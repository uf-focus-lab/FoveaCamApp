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

const retire = vi.hoisted(() => vi.fn());
const h = vi.hoisted(() => {
  const trackers: Record<string, { push: (r: unknown) => void }> = {};
  function tracker(_pipe: string, node: string) {
    const queue: unknown[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    const t = {
      arm: () => {},
      release: () => {
        closed = true;
        wake?.();
      },
      probe: () => ({}),
      async *[Symbol.asyncIterator]() {
        while (!closed) {
          if (queue.length) yield queue.shift();
          else await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    };
    trackers[node] = {
      push: (r) => {
        queue.push(r);
        wake?.();
      },
    };
    return t;
  }
  return { triple: {} as unknown, trackers, tracker };
});

vi.mock("core/Tracker", () => ({ createChainedTracker: h.tracker, createChainedHybridTracker: h.tracker }));
vi.mock("@lib/stereo", () => ({
  deriveFoveaIntrinsics: (_u: unknown, _a: unknown, zoom: number) => ({ f: { x: 1000 * zoom, y: 500 * zoom } }),
}));
vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => h.triple,
  loadMotionCalibration: async () => ({ calibration: { id: "steered" }, dispose: () => {} }),
}));
vi.mock("@orchestrator/graph-topology", () => ({ registerGraphWiring: () => () => {} }));
vi.mock("@orchestrator/undistort-pipe", () => ({
  advertiseHomographyUndistortPipe: (_s: unknown, camera: { serial: string }) => `undistort/${camera.serial}`,
  advertiseUndistortPipe: () => "undistort/C",
  retireUndistortPipe: (_s: unknown, id: string) => retire(id),
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, stop: async () => {} }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ build: () => {}, stop: async () => {} }),
  rawTripleShot: () => null,
}));

import splitTrackingSession from "@modules/split-tracking/session";
import { nodeId } from "@lib/orchestrator/graph-contract";

let node: MotionNode;
let motion: FakeMotion;
let close: (() => Promise<void>) | null = null;

beforeEach(() => {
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
  const session = splitTrackingSession(
    { connect: () => ({ shmName: "/c", spec: { channels: 4, bytesPerFrame: 4 } }), disconnect: () => {} } as never,
    {} as never,
    {} as never,
  );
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

it("links each fovea brick to its eye's mirror pose and unlinks it before the brick retires", async () => {
  retire.mockClear();
  await setup();
  expect(motion.linkPose.mock.calls).toEqual([
    ["L", "undistort/L"],
    ["R", "undistort/R"],
  ]);
  const unlinks = motion.linkPose.mock.results.map((r) => r.value as Mock);
  await close!();
  close = null;
  for (const [i, unlink] of unlinks.entries()) {
    const retired = retire.mock.calls.findIndex(([id]) => id === `undistort/${"LR"[i]}`);
    expect(retired).toBeGreaterThanOrEqual(0);
    expect(unlink).toHaveBeenCalledOnce();
    expect(unlink.mock.invocationCallOrder[0]).toBeLessThan(retire.mock.invocationCallOrder[retired]!);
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
