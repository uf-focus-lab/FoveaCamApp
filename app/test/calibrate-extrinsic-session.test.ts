// calibrate-extrinsic drives the mirrors in raw volts through one motion
// lease: the CAL servo steers it, FIN rests it, PRV follows the preview pose,
// a capture pairs each eye's frame with the modelled mirror pose at the
// middle of the frame's exposure, and idle releases it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Motion, Pose } from "core/Motion";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { MotionNode, setMotionNodeForTest, type MotionLease } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { createEndpointPair, flush } from "./fake-endpoint";
import { makeFakeDevice, makeFakeMotion, settle, type FakeMotion } from "./helpers/fake-device";

type P = { x: number; y: number };

const h = vi.hoisted(() => ({
  servo: null as null | { motion: unknown; stopped: boolean },
  writes: [] as Array<{ path: string; value: unknown }>,
  frameTs: { L: 7_000n as bigint | null, R: null as bigint | null },
  fit: null as unknown,
  saved: vi.fn(async (_results: unknown[]) => ({})),
}));

const lease = (serial: string) => ({ camera: { serial, vendor: "v", model: "m" }, release: () => {} });

vi.mock("@orchestrator/registry", () => ({
  matchTriple: async () => ({ L: lease("L"), C: lease("C"), R: lease("R") }),
  retryUntil: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@orchestrator/calibration", () => ({
  loadIntrinsic: async () => ({ undistort: { angular: (pts: P[]) => pts, position: (pts: P[]) => pts } }),
  fitExtrinsicRegression: async () => h.fit,
  tripleConfigPath: async () => ["triples", "hash"],
  rawMotionCalibration: () => ({ id: "identity", eyeModels: ["identity", "identity"], lagUs: 1000 }),
}));
vi.mock("@orchestrator/marker-tracker", () => ({
  startServo: (_l: unknown, _r: unknown, o: { motion: unknown }) => {
    const servo = { motion: o.motion, stopped: false };
    h.servo = servo;
    return {
      override: { left: null, right: null },
      stop: () => {
        servo.stopped = true;
      },
    };
  },
}));
vi.mock("@orchestrator/marker-calibration", () => {
  const tracker = (role: string) => ({
    target: { img_pts: [{ x: 1, y: 1 }], obj_pts: [{ x: 0, y: 0, z: 0 }] },
    centerAbsolute: { x: 0.1, y: 0.2 },
    otherTargets: [],
    get frame() {
      const ts = h.frameTs[role as "L" | "R"];
      return ts === undefined ? null : { deviceTimestamp: ts, exposureMidpoint: ts === null ? null : ts - 2_000n };
    },
  });
  return {
    createTrackerTriple: () => ({ L: tracker("L"), C: tracker("C"), R: tracker("R") }),
    bindDetections: (_t: unknown, _taps: unknown, cb: () => void) => cb(),
    detectionViews: () => ({ L: {}, C: {}, R: {} }),
    retarget: () => {},
    stopTriple: () => null,
  };
});
vi.mock("@orchestrator/store-hub", () => ({
  read: async (_p: unknown, fallback: unknown) => fallback,
  write: async (p: string[], value: unknown) => void h.writes.push({ path: p.join("/"), value }),
}));
vi.mock("@orchestrator/controller-calibration", () => ({ saveToController: h.saved }));
vi.mock("@orchestrator/graph-topology", () => ({ registerGraphWiring: () => () => {} }));
vi.mock("@orchestrator/native-probes", () => ({ registerNativeProbe: () => () => {} }));
vi.mock("@orchestrator/session-resources", async (orig) => ({
  ...(await orig<object>()),
  publishSerials: () => {},
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, start: async () => true, stop: async () => true }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ build: () => {}, stop: async () => {}, activeCapture: Promise.resolve() }),
  rawTripleShot: () => null,
}));

import calibrateExtrinsicSession from "@modules/calibrate-extrinsic/session";

let node: MotionNode;
let motion: FakeMotion;
let close: (() => Promise<void>) | null = null;

const eye = (volts: P, mirror: P) => ({
  d: { x: 0, y: 0 },
  volts,
  rate: { x: 0, y: 0 },
  held: true,
  mirror: { d: { x: 0, y: 0 }, volts: mirror, rate: { x: 0, y: 0 } },
});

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
  h.writes = [];
});

afterEach(async () => {
  await close?.();
  close = null;
  setActiveController(null);
  setMotionNodeForTest(null);
});

async function setup() {
  const session = calibrateExtrinsicSession(
    { connect: () => ({ shmName: "/c", spec: { channels: 1, bytesPerFrame: 1 } }), disconnect: () => {} } as never,
    {} as never,
  );
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  const client = new Channel(b);
  session.attach(server);
  session.subscribe(server);
  close = async () => {
    session.unsubscribe(server);
    await session.drained();
  };
  for (let i = 0; i < 10; i++) await flush();
  await settle();
  return {
    call: (cmd: string, arg?: unknown) => client.request(topic.command("calibrate-extrinsic", cmd), arg),
  };
}

describe("calibrate-extrinsic actuation", () => {
  it("leases both mirrors in raw volts and hands the lease to the CAL servo", async () => {
    await setup();
    expect(node.owners()).toEqual({ L: "calibrate-extrinsic", R: "calibrate-extrinsic" });
    expect(motion.setCalibration).toHaveBeenLastCalledWith(expect.objectContaining({ lagUs: 1000 }));
    expect((h.servo!.motion as MotionLease).owner).toBe("calibrate-extrinsic");
  });

  it("pairs each eye's frame with the modelled pose at the middle of its exposure", async () => {
    const { call } = await setup();
    motion.poseAt.mockImplementation((t: bigint | number) =>
      ({
        controllerUs: 0,
        left: eye({ x: 9, y: 9 }, t === 5_000n ? { x: 1, y: 2 } : { x: 5, y: 5 }),
        right: eye({ x: 9, y: 9 }, { x: 3, y: 4 }),
      }) as Pose,
    );
    await call("capture");
    const records = h.writes.at(-1)!.value as Array<{ L: { voltage: P }; R: { voltage: P } }>;
    expect(records[0]!.L.voltage).toEqual({ x: 1, y: 2 });
    expect(records[0]!.R.voltage).toEqual({ x: 3, y: 4 });
  });

  it("rests the mirrors in FIN, follows the preview pose in PRV and releases them on idle", async () => {
    h.fit = {
      A2V: { predict: (p: P) => ({ x: p.x * 10, y: p.y * 10 }) },
      V2A: { predict: (p: P) => ({ x: p.x / 10, y: p.y / 10 }) },
    };
    const { call } = await setup();
    motion.setPose({ controllerUs: 0, left: eye({ x: 0, y: 0 }, { x: 0, y: 0 }), right: eye({ x: 0, y: 0 }, { x: 0, y: 0 }) });
    for (let i = 0; i < 10; i++) await call("capture");
    await call("finalize");
    expect(h.servo!.stopped).toBe(true);
    expect(motion.halt).toHaveBeenCalled();

    await call("setStep", { step: "PRV" });
    await call("setPreviewTarget", { p: { x: 0.1, y: -0.2 } });
    expect(motion.follow).toHaveBeenLastCalledWith("both", { volts: [{ x: 1, y: -2 }, { x: 1, y: -2 }] });

    await close!();
    close = null;
    expect(node.owners()).toEqual({ L: null, R: null });
  });

  it("confirm saves both steering fits and the rig values to the controller", async () => {
    h.fit = {
      A2V: { predict: (p: P) => p },
      V2A: { predict: (p: P) => p },
      magnification: 6,
    };
    const { call } = await setup();
    motion.setPose({ controllerUs: 0, left: eye({ x: 0, y: 0 }, { x: 0, y: 0 }), right: eye({ x: 0, y: 0 }, { x: 0, y: 0 }) });
    for (let i = 0; i < 10; i++) await call("capture");
    await call("finalize");
    await call("confirm");

    const results = h.saved.mock.calls.at(-1)![0] as Array<Record<string, unknown>>;
    expect(results.map((r) => [r.kind, r.role, r.camera])).toEqual([
      ["steering", "L", "L"],
      ["steering", "R", "R"],
      ["rig", undefined, undefined],
    ]);
    expect(h.writes.some((w) => w.path.endsWith(`/${results[0]!.id}`))).toBe(true);
    expect(results[0]!.fit).toBe(h.fit);
    expect(results[0]!.magnification).toBe(6);
  });
});
