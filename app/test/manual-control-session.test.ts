// manual-control drives the mirrors through the motion node: each target
// change is one follow once the triple's motion calibration has landed, a
// split eye follows its pinned volts, a reconnect re-sends the target, and
// idle releases the mirrors.

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Motion } from "core/Motion";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { createEndpointPair, flush } from "./fake-endpoint";
import { makeFakeDevice, makeFakeMotion, settle, type FakeMotion } from "./helpers/fake-device";

const retire = vi.hoisted(() => vi.fn());
const h = vi.hoisted(() => ({
  triple: null as unknown,
  loads: 0,
  pending: null as null | (() => void),
  pipe: () => ({ pipeId: "p", retire: () => {}, retune: () => {} }),
  expose: null as null | ((request: unknown) => () => void),
  poseReady: null as null | (() => boolean),
}));

const CALIBRATION = { id: "steered", eyeModels: ["identity", "identity"] };

vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => h.triple,
  loadMotionCalibration: async () => {
    h.loads++;
    if (h.pending === null) return { calibration: CALIBRATION, dispose: () => {} };
    await new Promise<void>((resolve) => (h.pending = resolve));
    return { calibration: CALIBRATION, dispose: () => {} };
  },
}));
vi.mock("@orchestrator/trigger-sync", () => ({
  createTriggerSync: (opts: { poseReady: () => boolean; expose: (request: unknown) => () => void }) => {
    h.expose = opts.expose;
    h.poseReady = opts.poseReady;
    return { tick: () => {}, setActive: () => {}, stop: async () => {} };
  },
}));
vi.mock("@orchestrator/graph-topology", () => ({ registerGraphWiring: () => () => {} }));
vi.mock("@orchestrator/store-hub", () => ({ read: async (_p: unknown, fallback: unknown) => fallback }));
vi.mock("@orchestrator/anaglyph-style", () => ({
  readAnaglyphStyle: async () => ({}),
  subscribeAnaglyphStyle: () => () => {},
}));
vi.mock("@orchestrator/undistort-pipe", () => ({
  advertiseUndistortPipe: () => "undistort/C",
  advertiseHomographyUndistortPipe: (_s: unknown, camera: { serial: string }) => `undistort/${camera.serial}`,
  retireUndistortPipe: (_s: unknown, id: string) => retire(id),
}));
vi.mock("@orchestrator/stereo-pipe", () => ({
  createStereoPipe: () => h.pipe(),
  SIGNED_DISPARITY_WINDOW: {},
  SIGNED_DISPARITY_HEATMAP_RANGE: {},
}));
vi.mock("@orchestrator/heatmap-pipe", () => ({ createHeatmapPipe: () => h.pipe() }));
vi.mock("@orchestrator/composite-pipe", () => ({ createCompositePipe: () => h.pipe() }));
vi.mock("@orchestrator/vision-worker-host", () => ({
  createVisionWorker: () => ({ sendParams: () => {}, terminate: () => {} }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ build: () => {}, stop: async () => {}, activeCapture: Promise.resolve() }),
}));
vi.mock("@modules/manual-control/recording", () => ({
  createRecording: () => ({ active: false, start: async () => true, stop: async () => true }),
}));
vi.mock("@orchestrator/session-resources", async (orig) => ({
  ...(await orig<object>()),
  publishSerials: () => {},
}));
vi.mock("@lib/stereo", () => ({
  inverseTriangulate: (a: { x: number; y: number }) => ({ l: { x: a.x, y: a.y }, r: { x: -a.x, y: a.y } }),
  vergeToDistance: () => Infinity,
  createQMatrix: () => [],
  deriveFoveaIntrinsics: () => ({}),
}));

import manualControlSession from "@modules/manual-control/session";

let node: MotionNode;
let motions: FakeMotion[];
const open: Array<() => Promise<void>> = [];
const motion = () => motions.at(-1)!;

function setup() {
  const lease = (serial: string) => ({
    camera: { serial, getFeatureInt: () => 16 },
    release: () => {},
  });
  const identity = { L: (v: unknown) => v, R: (v: unknown) => v, C: () => ({ x: 0, y: 0 }) };
  h.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    conv: { A2V: identity, V2A: identity, A2H: identity, A2P: identity },
    undistort: null,
    baselineMm: 60,
    configPath: [],
  };
  const broker = {
    connect: () => ({ shmName: "/c", spec: { width: 4, height: 4, channels: 4, bytesPerFrame: 64 } }),
    disconnect: () => {},
  };
  const session = manualControlSession(broker as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  const client = new Channel(b);
  const telemetry: Record<string, unknown> = {};
  client.on(topic.telemetry("manual-control"), (patch: Record<string, unknown>) => Object.assign(telemetry, patch));
  session.attach(server);
  session.subscribe(server);
  open.push(async () => {
    session.unsubscribe(server);
    await session.drained();
  });
  const call = (cmd: string, arg?: unknown) => client.request(topic.command("manual-control", cmd), arg);
  return { session, server, call, telemetry };
}

async function ready() {
  for (let i = 0; i < 20; i++) await flush();
  await settle();
}

beforeEach(() => {
  motions = [];
  node = new MotionNode({
    open: () => {
      const m = makeFakeMotion();
      motions.push(m);
      return m as unknown as Motion;
    },
  });
  setMotionNodeForTest(node);
  const device = makeFakeDevice();
  node.bindController(device as never);
  setActiveController(device as never);
  h.loads = 0;
  h.pending = null;
});

afterEach(async () => {
  for (const close of open.splice(0)) await close();
  setActiveController(null);
  setMotionNodeForTest(null);
});

describe("manual-control actuation", () => {
  it("links each fovea brick to its eye's mirror pose and unlinks it before the brick retires", async () => {
    retire.mockClear();
    setup();
    await ready();
    expect(motion().linkPose.mock.calls).toEqual([
      ["L", "undistort/L"],
      ["R", "undistort/R"],
    ]);
    const unlinks = motion().linkPose.mock.results.map((r) => r.value as Mock);
    for (const close of open.splice(0)) await close();
    for (const [i, unlink] of unlinks.entries()) {
      const retired = retire.mock.calls.findIndex(([id]) => id === `undistort/${"LR"[i]}`);
      expect(retired).toBeGreaterThanOrEqual(0);
      expect(unlink).toHaveBeenCalledOnce();
      expect(unlink.mock.invocationCallOrder[0]).toBeLessThan(retire.mock.invocationCallOrder[retired]!);
    }
  });

  it("loads the motion calibration and follows each steer as one angle pair", async () => {
    const { call } = setup();
    await ready();
    expect(node.owners()).toEqual({ L: "manual-control", R: "manual-control" });
    expect(motion().setCalibration).toHaveBeenLastCalledWith(CALIBRATION);
    motion().follow.mockClear();

    await call("steer", { mode: "angle", value: { x: 0.1, y: 0.2 } });
    expect(motion().follow).toHaveBeenCalledOnce();
    expect(motion().follow).toHaveBeenCalledWith("both", { angles: [{ x: 0.1, y: 0.2 }, { x: -0.1, y: 0.2 }] });
  });

  it("sends nothing before the calibration lands, then the latest target", async () => {
    h.pending = () => {};
    const { call } = setup();
    await ready();
    await call("steer", { mode: "angle", value: { x: 0.3, y: 0 } });
    expect(motion().follow).not.toHaveBeenCalled();
    h.pending!();
    await settle();
    expect(motion().follow).toHaveBeenCalledWith("both", { angles: [{ x: 0.3, y: 0 }, { x: -0.3, y: 0 }] });
  });

  it("follows a split eye's pinned volts and the other eye's angle", async () => {
    const { call } = setup();
    await ready();
    await call("steer", { mode: "angle", value: { x: 0.1, y: 0 } });
    motion().follow.mockClear();
    await call("splitEye", { side: "l", volt: { x: 5, y: 6 } });
    expect(motion().follow.mock.calls).toEqual([
      ["L", { volts: { x: 5, y: 6 } }],
      ["R", { angles: { x: -0.1, y: 0 } }],
    ]);
  });

  it("stops a dragged split eye at the lane's range", async () => {
    const { call } = setup();
    await ready();
    const lane = { limits: { rangeVolts: 5, slewVoltsPerMs: 8 } };
    motion().probe.mockReturnValue({ loop: {}, lanes: [lane, lane] } as never);
    await call("steer", { mode: "angle", value: { x: 0.1, y: 0 } });
    motion().follow.mockClear();
    await call("splitEye", { side: "l", volt: { x: 9, y: -6 } });
    expect(motion().follow.mock.calls[0]).toEqual(["L", { volts: { x: 5, y: -5 } }]);
  });

  it("marks refused mirror targets until the next accepted follow", async () => {
    const { call, telemetry } = setup();
    await ready();
    motion().follow.mockImplementationOnce(() => {
      throw Object.assign(new Error("refused"), { code: "Slew" });
    });
    await call("steer", { mode: "angle", value: { x: 0.1, y: 0 } });
    await flush();
    const refusal = { fault: "Slew", detail: null };
    expect(telemetry.refused).toEqual({ L: refusal, R: refusal });
    await call("steer", { mode: "angle", value: { x: 0.05, y: 0 } });
    await flush();
    expect(telemetry.refused).toEqual({ L: null, R: null });
  });

  it("re-sends the target to a reconnected controller", async () => {
    const { call } = setup();
    await ready();
    await call("steer", { mode: "angle", value: { x: 0.2, y: 0.1 } });
    const device = makeFakeDevice();
    node.bindController(device as never);
    setActiveController(device as never);
    await new Promise((r) => setTimeout(r, 80));
    expect(h.loads).toBe(2);
    expect(motion().setCalibration).toHaveBeenLastCalledWith(CALIBRATION);
    expect(motion().follow).toHaveBeenLastCalledWith("both", { angles: [{ x: 0.2, y: 0.1 }, { x: -0.2, y: 0.1 }] });
  });

  it("shows halted while the output is off and the next steer moves the mirrors again", async () => {
    const { call, telemetry } = setup();
    await ready();
    await node.operator(false);
    motion().follow.mockClear();
    await call("steer", { mode: "angle", value: { x: 0.1, y: 0 } });
    await flush();
    expect(motion().follow).not.toHaveBeenCalled();
    expect(telemetry.motion_status).toMatchObject({ kind: "halted", state: "fault", text: "halted" });
    expect(h.poseReady!()).toBe(false);
    await node.operator(true);
    await flush();
    expect(motion().follow).not.toHaveBeenCalled();
    await call("steer", { mode: "angle", value: { x: 0.2, y: 0 } });
    await flush();
    expect(motion().follow).toHaveBeenLastCalledWith("both", { angles: [{ x: 0.2, y: 0 }, { x: -0.2, y: 0 }] });
    expect(telemetry.motion_status).toBeNull();
  });

  it("exposes trigger-sync pairs as one native repeating request", async () => {
    setup();
    await ready();
    const stop = h.expose!({ cameras: ["L", "R"], pulseUs: 2000, settleUs: 300, minIntervalMs: 25, postExposureMs: 1 });
    expect(motion().expose).toHaveBeenCalledOnce();
    expect(motion().expose).toHaveBeenCalledWith({ cameras: ["L", "R"], pulseUs: 2000, afterSettleUs: 300, everyUs: 25_000 });
    const id = motion().expose.mock.results[0]!.value;
    stop();
    expect(motion().cancelExposure).toHaveBeenCalledWith(id);
  });

  it("releases the mirrors when the session idles", async () => {
    const { session, server } = setup();
    await ready();
    session.unsubscribe(server);
    await session.drained();
    expect(node.owners()).toEqual({ L: null, R: null });
    expect(motion().halt).toHaveBeenCalled();
    expect(node.calibrationId).toBe("identity");
  });
});
