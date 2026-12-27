// calibrate-distortion: each fovea's latest projection fit reaches its pipe,
// late fits are dropped after idle, and the native node of the center's marker
// drives the mirrors once the motion calibration has landed.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Motion } from "core/Motion";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { makeFakeDevice, makeFakeMotion, settle, type FakeMotion } from "./helpers/fake-device";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { createEndpointPair, flush } from "./fake-endpoint";
import { graphReport, setGraph } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";

const h = vi.hoisted(() => ({
  triple: {} as unknown,
  detect: {} as Record<string, () => void>,
  fit: vi.fn(),
  push: vi.fn(() => true),
  center: { x: 1, y: 2 } as { x: number; y: number } | null,
}));

vi.mock("core/Aravis", () => ({ pushHomography: h.push }));
vi.mock("core/Vision", () => ({ findHomography: h.fit }));
vi.mock("core/Geometry", () => ({ area: () => 1 }));
vi.mock("@lib/marker", () => ({
  CORNER_OBJ_POINTS: [],
  transformPoints: () => [],
  relativeToAbsolute: () => [],
  bilinearInterpolate: () => [{ x: 1, y: 2 }],
}));
vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => h.triple,
  loadMotionCalibration: async () => ({ calibration: { id: "steered" }, dispose: () => {} }),
}));
vi.mock("@orchestrator/marker-calibration", () => ({
  createTrackerTriple: () => Object.fromEntries(["L", "C", "R"].map((role) => [role, {
    get centerAbsolute() {
      return h.center;
    },
    target: { img_pts: [], obj_pts: [] },
    onDetection: (cb: () => void) => {
      h.detect[role] = cb;
      return () => { delete h.detect[role]; };
    },
  }])),
  detectionViews: () => ({}),
  retarget: () => {},
  stopTriple: () => null,
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, stop: async () => {} }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ build: () => {}, stop: async () => {} }),
  rawTripleShot: () => null,
}));

import calibrateDistortionSession from "@modules/calibrate-distortion/session";

let node: MotionNode;
let motion: FakeMotion;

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
  h.center = { x: 1, y: 2 };
});

afterEach(() => {
  setActiveController(null);
  setMotionNodeForTest(null);
});

function setupTriple(cleanup: string[] = []) {
  const lease = (serial: string) => ({
    camera: { serial, getFeatureInt: () => 16 },
    release: () => cleanup.push(`release ${serial}`),
  });
  h.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    undistort: { calibration: {}, angular: (pts: unknown) => pts },
    configPath: [],
  };
}


it("publishes each eye's latest fit to its projection pipe and rejects fits finishing after idle", async () => {
  const lhs = nodeId.undistort("L");
  const rhs = nodeId.undistort("R");
  const cleanup: string[] = [];
  setupTriple(cleanup);
  const { push } = h, memory = memoryGraph();
  push.mockClear();
  setGraph({
    ...memory,
    apply(owner, description) {
      if (owner === "calibrate-distortion" && !description.nodes) cleanup.push("graph");
      return memory.apply(owner, description);
    },
  });
  const session = calibrateDistortionSession();
  const [a] = createEndpointPair();
  const ch = new Channel(a);
  session.subscribe(ch);
  for (let i = 0; i < 8; i++) await flush();

  const inputs = (id: string) => graphReport().find((row) => row.id === id)?.inputs.map(({ from }) => from);
  expect([lhs, rhs].map(inputs)).toEqual([[nodeId.convert("L")], [nodeId.convert("R")]]);
  h.detect.L();
  expect(h.fit).not.toHaveBeenCalled();

  const first = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  h.fit.mockReturnValue(first);
  h.detect.C();
  await flush();
  expect(push.mock.calls).toEqual([[lhs, 0n, first], [rhs, 0n, first]]);

  let finish!: (fit: Float64Array) => void;
  h.fit.mockReturnValue(new Promise<Float64Array>((resolve) => { finish = resolve; }));
  h.detect.L();
  session.unsubscribe(ch);
  await session.drained();
  finish(first);
  await flush();

  expect(push).toHaveBeenCalledTimes(2);
  expect(cleanup).toEqual(["graph", "release L", "release C", "release R"]);
  expect(graphReport().filter(({ epoch }) => epoch)).toEqual([]);
});

it("points no mirror after a halt until it is told to follow", async () => {
  setupTriple();
  const session = calibrateDistortionSession();
  const [a, b] = createEndpointPair();
  const tele: Record<string, any> = {};
  const client = new Channel(b);
  client.on(topic.telemetry("calibrate-distortion"), patch => Object.assign(tele, patch));
  const ch = new Channel(a);
  session.attach(ch);
  session.subscribe(ch);
  await settle();
  const follow = () => client.request(topic.command("calibrate-distortion", "follow"), undefined);
  const offered = () => session.commandList().find(({ name }) => name === "follow");
  h.fit.mockReturnValue(new Float64Array(9));
  await vi.waitFor(() => expect(motion.linkSetpoint).toHaveBeenCalledTimes(2));
  await node.operator(false);
  await vi.waitFor(() => expect(tele.motion_status).toMatchObject({ kind: "halted", text: "halted" }));
  expect(offered()).toMatchObject({ unavailable: "The mirror output is switched off.", moves: true });
  await expect(follow()).rejects.toThrow("switched off");
  await node.operator(true);
  await vi.waitFor(() => expect(tele.motion_status).toMatchObject({ kind: "waiting" }));
  await client.request(topic.command("calibrate-distortion", "setTargetId"), { role: "C", id: 3 });
  h.detect.C();
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(motion.linkSetpoint).toHaveBeenCalledTimes(2);
  expect(offered()).toMatchObject({ unavailable: null });
  await follow();
  expect(motion.linkSetpoint).toHaveBeenCalledTimes(4);
  await vi.waitFor(() => expect(tele.motion_status).toBeNull());
  session.unsubscribe(ch);
  await session.drained();
});

it("points no mirror after a lost link until it is told to follow", async () => {
  setupTriple();
  const session = calibrateDistortionSession();
  const [a, b] = createEndpointPair();
  const tele: Record<string, any> = {};
  const client = new Channel(b);
  client.on(topic.telemetry("calibrate-distortion"), patch => Object.assign(tele, patch));
  const ch = new Channel(a);
  session.attach(ch);
  session.subscribe(ch);
  await settle();
  const follow = () => client.request(topic.command("calibrate-distortion", "follow"), undefined);
  const offered = () => session.commandList().find(({ name }) => name === "follow");
  h.fit.mockReturnValue(new Float64Array(9));
  await vi.waitFor(() => expect(motion.linkSetpoint).toHaveBeenCalledTimes(2));
  await node.unbindController();
  await vi.waitFor(() => expect(tele.motion_status).toMatchObject({ kind: "halted", title: "Mirror output is off · The controller disconnected" }));
  expect(offered()).toMatchObject({ unavailable: "The controller disconnected.", moves: true });
  await expect(follow()).rejects.toThrow("disconnected");
  const device = makeFakeDevice();
  node.bindController(device as never);
  setActiveController(device as never);
  await vi.waitFor(() => expect(tele.motion_status).toMatchObject({ kind: "waiting", title: "Waiting since the controller disconnected" }));
  await client.request(topic.command("calibrate-distortion", "setTargetId"), { role: "C", id: 3 });
  h.detect.C();
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(motion.linkSetpoint).not.toHaveBeenCalled();
  expect(offered()).toMatchObject({ unavailable: null });
  await follow();
  expect(motion.linkSetpoint).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(tele.motion_status).toBeNull());
  session.unsubscribe(ch);
  await session.drained();
});

it("the center's marker drives both mirrors natively once they are calibrated", async () => {
  setupTriple();
  const session = calibrateDistortionSession();
  const ch = new Channel(createEndpointPair()[0]);
  session.subscribe(ch);
  await settle();
  expect(node.owners()).toEqual({ L: "calibrate-distortion", R: "calibrate-distortion" });
  expect(motion.setCalibration).toHaveBeenLastCalledWith({ id: "steered" });
  const mirror = graphReport().find(({ kind }) => kind === "mirror-out")!;
  expect(mirror.inputs[0]!.from).toBe("win/calibrate-distortion/aim");
  expect(graphReport().find(({ id }) => id === "win/calibrate-distortion/aim")!.inputs[0]!.from).toBe(nodeId.detect("C"));
  h.fit.mockReturnValue(new Float64Array(9));
  h.detect.C();
  expect(motion.follow).not.toHaveBeenCalled();

  session.unsubscribe(ch);
  await session.drained();
  expect(node.owners()).toEqual({ L: null, R: null });
});
