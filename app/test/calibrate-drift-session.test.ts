// calibrate-drift measures the absolute drift against the raw (drift-free)
// own angle: with a non-zero drift already stored, a mirror sitting exactly
// on the marker re-derives that same drift, the servo origin removes it once,
// the servo runs in own angles on drift-free steering, and Update writes only
// the drift keys.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Motion } from "core/Motion";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { makeFakeDevice, makeFakeMotion, type FakeMotion } from "./helpers/fake-device";
import { slotOf } from "@lib/calibration-codec";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { useCoordinateConversions } from "@lib/coordinate-conversions";
import { createEndpointPair, flush } from "./fake-endpoint";

type P = { x: number; y: number };

const ctl = vi.hoisted(() => ({
  disk: new Map<string, Record<string, unknown>>(),
  updates: [] as Array<{ path: string; patch: Record<string, unknown> }>,
  servoMotion: null as unknown,
  servoSpace: null as unknown,
  center: { x: 0, y: 0 } as P,
  origins: null as { left: () => P; right: () => P } | null,
  triple: null as unknown,
  saved: vi.fn(async (_results: unknown[]) => ({})),
  bound: null as Map<number, { header: { id: string } }> | null,
}));

const cubic = (k: number) => ({ x: [0, 0, 0, 0, 0, 0, 0, k, 0, 0], y: [0, 0, 0, 0, 0, 0, 0, 0, k, 0] });
const LOADED = {
  id: "steering",
  eyeModels: [
    { a2v: cubic(10), v2a: cubic(0.1), drift: { x: 0.01, y: -0.02 } },
    { a2v: cubic(5), v2a: cubic(0.2), drift: { x: -0.03, y: 0.04 } },
  ],
};
vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => ctl.triple,
  loadMotionCalibration: async () => ({ calibration: LOADED, dispose: () => {} }),
}));
vi.mock("@orchestrator/graph-topology", () => ({ registerGraphWiring: () => () => {} }));
vi.mock("@orchestrator/store-hub", () => {
  const key = (p: string | string[]) => (Array.isArray(p) ? p.join("/") : p);
  return {
    read: async (p: string | string[], fallback: unknown) => ctl.disk.get(key(p)) ?? fallback,
    list: async (dir: string) =>
      [...ctl.disk.keys()].filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1)),
    write: async (p: string | string[], value: never) => void ctl.disk.set(key(p), value),
    update: async (p: string | string[], patch: Record<string, unknown>) => {
      ctl.updates.push({ path: key(p), patch });
      ctl.disk.set(key(p), { ...ctl.disk.get(key(p)), ...patch });
    },
  };
});
vi.mock("@orchestrator/controller-calibration", () => ({ saveToController: ctl.saved, boundRecordsFor: async () => ctl.bound }));
vi.mock("@orchestrator/marker-tracker", () => ({
  startServo: (_l: unknown, _r: unknown, o: { motion: unknown; space: unknown; originLeft: () => P; originRight: () => P }) => {
    ctl.origins = { left: o.originLeft, right: o.originRight };
    ctl.servoMotion = o.motion;
    ctl.servoSpace = o.space;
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

/** The motion thread models each mirror at `mirror` raw own angles. */
function modelMirrors(mirror: { left: P; right: P }) {
  const eye = (angles: P) => ({
    d: { x: 0, y: 0 },
    volts: { x: 99, y: 99 },
    angles: { x: 99, y: 99 },
    rate: { x: 0, y: 0 },
    held: true,
    mirror: { d: { x: 0, y: 0 }, volts: { x: 99, y: 99 }, angles, rate: { x: 0, y: 0 } },
  });
  motion.setPose({ controllerUs: 0, left: eye(mirror.left), right: eye(mirror.right) });
}

const linear = (k: number) => ({
  expansions: ["x", "y"],
  parameters: { x: [k, 0], y: [0, k] },
  predict: ({ x, y }: P) => ({ x: x * k, y: y * k }),
});
const STORED = { drift_l: { x: 0.01, y: -0.02 }, drift_r: { x: -0.03, y: 0.04 } };
const CONFIG = "triples/abc";

function setup() {
  const lease = (serial: string) => ({
    camera: { vendor: "v", model: "m", serial, getFeatureInt: (f: string) => (f === "Width" ? 400 : 300) },
    release: () => {},
  });
  const inputs = {
    LE: { V2A: linear(0.1), A2V: linear(10), A2H: linear(1), magnification: 6 },
    RE: { V2A: linear(0.2), A2V: linear(5), A2H: linear(1) },
    CI: { undistort: null },
    config: { ...STORED },
  };
  ctl.disk.set(CONFIG, { ...STORED, zoom_override: 3 });
  ctl.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    inputs,
    conv: useCoordinateConversions(inputs as never),
    configPath: CONFIG.split("/"),
    undistort: { angular: (pts: P[]) => pts.map((p) => ({ x: p.x / 1000, y: p.y / 1000 })) },
    magnification: { L: 6, R: null },
    zoomOverride: null,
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
  return { tele, call };
}

/** Raw own angle that sees the center marker, given the stored drift. */
const rawOnMarker = (drift: P): P => ({ x: ctl.center.x / 1000 - drift.x, y: ctl.center.y / 1000 - drift.y });

async function settle() {
  for (let i = 0; i < 10; i++) await flush();
}

describe("calibrate-drift with a stored drift", () => {
  it("a mirror on the marker re-derives the stored drift and Update keeps it", async () => {
    const h = setup();
    await settle();
    expect(h.tele.ready).toBe(true);
    ctl.center = { x: 200, y: -100 };
    modelMirrors({ left: rawOnMarker(STORED.drift_l), right: rawOnMarker(STORED.drift_r) });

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

  it("Update stores each eye's steering with its drift on the controller", async () => {
    const record = (id: string, serial: string, created: string) =>
      ctl.disk.set(`calibrate-extrinsic/${id}`, {
        id,
        inner: { kind: "extrinsic", dataset: [{}] },
        outer: { created, associations: [{ cameraKey: `v_m_${serial}`, tripleHash: "abc", role: serial }] },
      } as never);
    record("a".repeat(32), "L", "2026-01-01");
    record("b".repeat(32), "L", "2026-02-01");
    record("c".repeat(32), "R", "2026-01-01");
    const h = setup();
    await settle();
    ctl.center = { x: 200, y: -100 };
    modelMirrors({ left: rawOnMarker(STORED.drift_l), right: rawOnMarker(STORED.drift_r) });

    await h.call("updateDrift", { role: "ALL" });
    await settle();

    const results = ctl.saved.mock.calls.at(-1)![0] as Array<Record<string, unknown>>;
    expect(results.map((r) => [r.kind, r.role, r.camera, r.id, r.magnification])).toEqual([
      ["steering", "L", "L", "b".repeat(32), 6],
      ["steering", "R", "R", "c".repeat(32), null],
    ]);
    expect((results[0]!.drift as P).x).toBeCloseTo(STORED.drift_l.x, 12);
    expect((results[1]!.drift as P).y).toBeCloseTo(STORED.drift_r.y, 12);
  });

  it("Update on the controller's own steering stays with that steering", async () => {
    ctl.disk.set(`calibrate-extrinsic/${"a".repeat(32)}`, {
      id: "a".repeat(32), inner: { kind: "extrinsic", dataset: [{}] }, outer: { created: "2026-03-01", associations: [{ cameraKey: "v_m_L", tripleHash: "abc", role: "L" }] },
    } as never);
    ctl.bound = new Map([[slotOf("steering", "L"), { header: { id: "older-L" } }], [slotOf("steering", "R"), { header: { id: "older-R" } }]]);
    const h = setup(), updates = ctl.updates.length;
    try {
      await settle();
      ctl.center = { x: 200, y: -100 };
      modelMirrors({ left: rawOnMarker(STORED.drift_l), right: rawOnMarker(STORED.drift_r) });
      await h.call("updateDrift", { role: "ALL" });
      await settle();
      expect((ctl.saved.mock.calls.at(-1)![0] as { id: string }[]).map(r => r.id)).toEqual(["older-L", "older-R"]);
      expect(ctl.updates).toHaveLength(updates);
    } finally {
      ctl.bound = null;
    }
  });

  it("shows the drift in use when the controller's steering is not the host's", async () => {
    const h = setup();
    ctl.disk.set(CONFIG, { drift_l: { x: 0.5, y: 0.5 }, drift_r: null });
    await settle();
    expect(h.tele.saved).toEqual({ L: STORED.drift_l, R: STORED.drift_r });
  });

  it("the servo origin is the raw own angle that sees the marker", async () => {
    setup();
    await settle();
    ctl.center = { x: -50, y: 300 };
    const left = ctl.origins!.left();
    const right = ctl.origins!.right();
    const want = { left: rawOnMarker(STORED.drift_l), right: rawOnMarker(STORED.drift_r) };
    expect(left.x).toBeCloseTo(want.left.x, 12);
    expect(left.y).toBeCloseTo(want.left.y, 12);
    expect(right.x).toBeCloseTo(want.right.x, 12);
    expect(right.y).toBeCloseTo(want.right.y, 12);
  });

  it("shows halted while the mirror output is off and restarts the servo once it returns", async () => {
    const { tele } = setup();
    await settle();
    await node.operator(false);
    await vi.waitFor(() => expect(tele.motion_status).toMatchObject({ kind: "halted", text: "halted" }));
    ctl.servoMotion = null;
    await node.operator(true);
    await vi.waitFor(() => expect(tele.motion_status).toBeNull());
    expect(ctl.servoMotion).not.toBeNull();
  });

  it("the servo steers the session's lease in own angles on drift-free steering", async () => {
    const h = setup();
    await settle();
    expect(node.owners()).toEqual({ L: "calibrate-drift", R: "calibrate-drift" });
    expect((ctl.servoMotion as { owner: string }).owner).toBe("calibrate-drift");
    expect(ctl.servoSpace).toBe("angles");
    const applied = motion.setCalibration.mock.calls.at(-1)![0] as typeof LOADED;
    expect(applied.id).toBe("steering/raw-steering");
    expect(applied.eyeModels.map((m) => m.drift)).toEqual([{ x: 0, y: 0 }, { x: 0, y: 0 }]);
    expect(applied.eyeModels[0]!.a2v).toEqual(LOADED.eyeModels[0]!.a2v);
    expect(h.tele.field).toBeCloseTo(0.4, 12);
  });
});
