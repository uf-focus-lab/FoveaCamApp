// calibrate-distortion: each fovea's latest projection fit reaches its pipe,
// late fits are dropped after idle, and the mirrors follow the center marker's
// angle through the motion node once its calibration has landed.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Motion } from "core/Motion";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { makeFakeDevice, makeFakeMotion, settle, type FakeMotion } from "./helpers/fake-device";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { UndistortPipeSeam } from "@orchestrator/undistort-pipe";
import { createEndpointPair, flush } from "./fake-endpoint";

const h = vi.hoisted(() => ({
  triple: {} as unknown,
  detect: {} as Record<string, () => void>,
  fit: vi.fn(),
  center: { x: 1, y: 2 } as { x: number; y: number } | null,
}));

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
vi.mock("@orchestrator/graph-topology", () => ({ registerGraphWiring: () => () => {} }));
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
    undistort: { angular: (pts: unknown) => pts },
    configPath: [],
  };
}

const broker = {
  connect: () => ({ shmName: "/c", spec: { channels: 4, bytesPerFrame: 4 } }),
  disconnect: () => {},
};
const seam = (): UndistortPipeSeam => ({
  advertise: () => 1,
  unadvertise: () => {},
  attach: vi.fn(),
  detach: () => {},
});

it("publishes each eye's latest fit to its projection pipe and rejects fits finishing after idle", async () => {
  const lhs = nodeId.undistort("L");
  const rhs = nodeId.undistort("R");
  const cleanup: string[] = [];
  setupTriple(cleanup);
  const undistort: UndistortPipeSeam = {
    advertise: () => 1,
    unadvertise: (id) => cleanup.push(`unadvertise ${id}`),
    attach: vi.fn(),
    detach: (id) => cleanup.push(`detach ${id}`),
  };
  const push = vi.fn(() => true);
  const session = calibrateDistortionSession(broker as never, {} as never, undistort, push);
  const [a] = createEndpointPair();
  const ch = new Channel(a);
  session.subscribe(ch);
  for (let i = 0; i < 8; i++) await flush();

  expect(undistort.attach).toHaveBeenCalledTimes(2);
  expect(undistort.attach).toHaveBeenCalledWith(nodeId.convert("L"), lhs, {
    homography: true, ringCapacity: 2, transparentBorder: true,
  });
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
  expect(cleanup).toEqual([
    `detach ${rhs}`, `unadvertise ${rhs}`, `detach ${lhs}`, `unadvertise ${lhs}`,
    "release L", "release C", "release R",
  ]);
});

it("shows halted while the mirror output is off, until the next center detection after it returns", async () => {
  setupTriple();
  const session = calibrateDistortionSession(broker as never, {} as never, seam(), vi.fn(() => true));
  const [a, b] = createEndpointPair();
  const tele: Record<string, any> = {};
  new Channel(b).on(topic.telemetry("calibrate-distortion"), patch => Object.assign(tele, patch));
  const ch = new Channel(a);
  session.attach(ch);
  session.subscribe(ch);
  await settle();
  h.fit.mockReturnValue(new Float64Array(9));
  await node.operator(false);
  await settle();
  expect(tele.motion_status).toMatchObject({ kind: "halted", text: "halted" });
  await node.operator(true);
  h.detect.C();
  await settle();
  expect(tele.motion_status).toBeNull();
  session.unsubscribe(ch);
  await session.drained();
});

it("follows the center marker's angle once calibrated, origin volts when it is lost", async () => {
  setupTriple();
  const session = calibrateDistortionSession(broker as never, {} as never, seam(), vi.fn(() => true));
  const ch = new Channel(createEndpointPair()[0]);
  session.subscribe(ch);
  await settle();
  expect(node.owners()).toEqual({ L: "calibrate-distortion", R: "calibrate-distortion" });
  expect(motion.setCalibration).toHaveBeenLastCalledWith({ id: "steered" });

  h.fit.mockReturnValue(new Float64Array(9));
  h.center = { x: 0.1, y: -0.2 };
  h.detect.C();
  expect(motion.follow).toHaveBeenLastCalledWith("both", { angles: { x: 0.1, y: -0.2 } });
  h.center = null;
  h.detect.C();
  expect(motion.follow).toHaveBeenLastCalledWith("both", { volts: { x: 0, y: 0 } });

  session.unsubscribe(ch);
  await session.drained();
  expect(node.owners()).toEqual({ L: null, R: null });
});
