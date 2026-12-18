// calibrate-drift measures the absolute drift against the raw (drift-free)
// fovea angle: with a non-zero drift already stored, a mirror sitting exactly
// on the marker re-derives that same drift, the servo origin removes it once,
// and Update writes only the drift keys.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Motion } from "core/Motion";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { makeFakeDevice, makeFakeMotion, type FakeMotion } from "./helpers/fake-device";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { useCoordinateConversions } from "@lib/coordinate-conversions";
import { createEndpointPair, flush } from "./fake-endpoint";

type P = { x: number; y: number };

const ctl = vi.hoisted(() => ({
  disk: new Map<string, Record<string, unknown>>(),
  updates: [] as Array<{ path: string; patch: Record<string, unknown> }>,
  servoMotion: null as unknown,
  center: { x: 0, y: 0 } as P,
  origins: null as { left: () => P; right: () => P } | null,
  triple: null as unknown,
}));

vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => ctl.triple,
  rawMotionCalibration: () => ({ id: "identity", eyeModels: ["identity", "identity"], lagUs: 1000 }),
}));
vi.mock("@orchestrator/graph-topology", () => ({ registerGraphWiring: () => () => {} }));
vi.mock("@orchestrator/store-hub", () => {
  const key = (p: string | string[]) => (Array.isArray(p) ? p.join("/") : p);
  return {
    read: async (p: string | string[], fallback: unknown) => ctl.disk.get(key(p)) ?? fallback,
    update: async (p: string | string[], patch: Record<string, unknown>) => {
      ctl.updates.push({ path: key(p), patch });
      ctl.disk.set(key(p), { ...ctl.disk.get(key(p)), ...patch });
    },
  };
});
vi.mock("@orchestrator/marker-tracker", () => ({
  startServo: (_l: unknown, _r: unknown, o: { motion: unknown; originLeft: () => P; originRight: () => P }) => {
    ctl.origins = { left: o.originLeft, right: o.originRight };
    ctl.servoMotion = o.motion;
    return { override: { left: null, right: null }, stop: () => {} };
  },
}));
vi.mock("@orchestrator/marker-calibration", () => ({
  createTrackerTriple: () => ({
    L: { target: {} },
    R: { target: {} },
    C: {
      get centerAbsolute() {
        return ctl.center;
      },
    },
  }),
  bindDetections: () => {},
  detectionViews: () => ({}),
  retarget: () => {},
  stopTriple: () => null,
}));
vi.mock("@orchestrator/session-resources", async (orig) => ({
  ...(await orig<object>()),
  publishSerials: () => {},
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, start: async () => true, stop: async () => true }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({
    capturing: false,
    activeCapture: Promise.resolve(),
    build: () => {},
    stop: async () => {},
  }),
  rawTripleShot: () => null,
}));

import calibrateDriftSession from "@modules/calibrate-drift/session";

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
});

afterEach(() => {
  setActiveController(null);
  setMotionNodeForTest(null);
});

/** The motion thread models each mirror at `mirror` volts. */
function modelMirrors(mirror: { left: P; right: P }) {
  const eye = (volts: P) => ({
    d: { x: 0, y: 0 },
    volts: { x: 99, y: 99 },
    rate: { x: 0, y: 0 },
    held: true,
    mirror: { d: { x: 0, y: 0 }, volts, rate: { x: 0, y: 0 } },
  });
  motion.setPose({ controllerUs: 0, left: eye(mirror.left), right: eye(mirror.right) });
}

const linear = (k: number) => ({ predict: ({ x, y }: P) => ({ x: x * k, y: y * k }) });
const STORED = { drift_l: { x: 0.01, y: -0.02 }, drift_r: { x: -0.03, y: 0.04 } };
const CONFIG = "triples/abc";

function setup() {
  const lease = (serial: string) => ({ camera: { serial }, release: () => {} });
  const inputs = {
    LE: { V2A: linear(0.1), A2V: linear(10) },
    RE: { V2A: linear(0.2), A2V: linear(5) },
    CI: { undistort: null },
    config: { ...STORED },
  };
  ctl.disk.set(CONFIG, { ...STORED, zoom_override: 3 });
  ctl.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    inputs,
    conv: useCoordinateConversions(inputs as never),
    configPath: CONFIG.split("/"),
    undistort: { angular: (pts: P[]) => pts },
  };
  const broker = {
    connect: () => ({ shmName: "/c", spec: { channels: 4, bytesPerFrame: 1 } }),
    disconnect: () => {},
  };
  const session = calibrateDriftSession(broker as never, {} as never);
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  const client = new Channel(b);
  session.attach(server);
  session.subscribe(server);
  const tele: Record<string, unknown> = {};
  client.on(topic.telemetry("calibrate-drift"), (p: Record<string, unknown>) =>
    Object.assign(tele, p),
  );
  const call = (cmd: string, arg?: unknown) =>
    client.request(topic.command("calibrate-drift", cmd), arg);
  return { tele, call, conv: (ctl.triple as { conv: ReturnType<typeof useCoordinateConversions> }).conv };
}

async function settle() {
  for (let i = 0; i < 10; i++) await flush();
}

describe("calibrate-drift with a stored drift", () => {
  it("a mirror on the marker re-derives the stored drift and Update keeps it", async () => {
    const h = setup();
    await settle();
    expect(h.tele.ready).toBe(true);
    ctl.center = { x: 0.2, y: -0.1 };
    // The calibrated conversion puts each mirror exactly on the marker.
    modelMirrors({ left: h.conv.A2V.L(ctl.center), right: h.conv.A2V.R(ctl.center) });

    await h.call("updateDrift", { role: "ALL" });
    await settle();

    const last = ctl.updates.at(-1)!;
    expect(last.path).toBe(CONFIG);
    expect(Object.keys(last.patch).sort()).toEqual(["drift_l", "drift_r"]);
    expect((last.patch.drift_l as P).x).toBeCloseTo(STORED.drift_l.x, 12);
    expect((last.patch.drift_l as P).y).toBeCloseTo(STORED.drift_l.y, 12);
    expect((last.patch.drift_r as P).x).toBeCloseTo(STORED.drift_r.x, 12);
    expect((last.patch.drift_r as P).y).toBeCloseTo(STORED.drift_r.y, 12);
    expect(ctl.disk.get(CONFIG)!.zoom_override).toBe(3);
  });

  it("the servo origin is the calibrated pose of the marker", async () => {
    const h = setup();
    await settle();
    ctl.center = { x: -0.05, y: 0.3 };
    const left = ctl.origins!.left();
    const right = ctl.origins!.right();
    const want = { left: h.conv.A2V.L(ctl.center), right: h.conv.A2V.R(ctl.center) };
    expect(left.x).toBeCloseTo(want.left.x, 12);
    expect(left.y).toBeCloseTo(want.left.y, 12);
    expect(right.x).toBeCloseTo(want.right.x, 12);
    expect(right.y).toBeCloseTo(want.right.y, 12);
  });

  it("the servo steers the session's motion lease in raw volts", async () => {
    setup();
    await settle();
    expect(node.owners()).toEqual({ L: "calibrate-drift", R: "calibrate-drift" });
    expect((ctl.servoMotion as { owner: string }).owner).toBe("calibrate-drift");
    expect(motion.setCalibration).toHaveBeenLastCalledWith(expect.objectContaining({ id: "identity", lagUs: 1000 }));
  });
});
