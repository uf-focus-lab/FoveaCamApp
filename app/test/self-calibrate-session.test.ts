// The drift session around a self-calibration: who holds the mirrors, what is
// written and when, and what the connector lists. Match answers come from an
// ideal rig at infinity; the mirrors stand where they were last sent.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Motion } from "core/Motion";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { makeFakeDevice, makeFakeMotion, type FakeMotion } from "./helpers/fake-device";
import { Channel, topic } from "@lib/orchestrator/protocol";
import type { SelfCalibration } from "@modules/calibrate-drift/contract";
import type { MatchAsk } from "@modules/calibrate-drift/self-calibrate";
import type { TileMatchAnswer } from "@lib/tile-match";
import { createEndpointPair, flush } from "./fake-endpoint";

type P = { x: number; y: number };
type Eye = "L" | "R";

const F = 1000, C = { x: 200, y: 150 }, ZOOM = 6;
const ctl = vi.hoisted(() => ({
  updates: [] as Array<{ path: string; patch: Record<string, unknown> }>,
  saved: vi.fn(async (_results: unknown[]) => ({})),
  triple: null as unknown,
  servo: { running: 0 },
  mirrors: { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } } as Record<"L" | "R", { x: number; y: number }>,
  seen: true,
  /** Turn of the fovea images that the swept field does not share, rad. */
  turn: 0,
  closed: 0,
  zoom: { L: 6, R: 6 },
  records: {} as Record<string, unknown>,
  gate: Promise.resolve() as Promise<void>,
  truth: { L: { x: 2e-3, y: 1e-3 }, R: { x: 1e-3, y: -2e-3 } } as Record<"L" | "R", { x: number; y: number }>,
}));

vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => ctl.triple,
  loadMotionCalibration: async () => ({ calibration: { id: "steering", eyeModels: [{ drift: { x: 0, y: 0 } }, { drift: { x: 0, y: 0 } }] }, dispose: () => {} }),
}));
vi.mock("@orchestrator/store-hub", () => ({
  read: async (path: string[], fallback: unknown) => ctl.records[path[1]!] ?? fallback,
  list: async () => Object.keys(ctl.records),
  update: async (p: string[], patch: Record<string, unknown>) => void ctl.updates.push({ path: p.join("/"), patch }),
}));
vi.mock("@orchestrator/controller-calibration", () => ({ saveToController: ctl.saved, boundRecordsFor: async () => null }));
vi.mock("@orchestrator/marker-servo", () => ({
  startMarkerServo: () => {
    ctl.servo.running++;
    let on = true;
    return {
      refresh: () => {},
      restart: () => {},
      stop: () => {
        if (on) ctl.servo.running--;
        on = false;
      },
    };
  },
}));
vi.mock("@orchestrator/marker-calibration", () => ({
  createTrackerTriple: () => ({ L: { target: {} }, R: { target: {} }, C: { centerAbsolute: null } }),
  bindDetections: () => {}, detectionViews: () => ({}), retarget: () => {}, stopTriple: () => null,
}));
vi.mock("@orchestrator/session-resources", async (orig) => ({ ...(await orig<object>()), publishSerials: () => {} }));
vi.mock("@orchestrator/raw-recording", () => ({ createRawRecording: () => ({ active: false, start: async () => true, stop: async () => true }) }));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ capturing: false, activeCapture: Promise.resolve(), build: () => {}, stop: async () => {} }),
  rawTripleShot: () => null,
}));
vi.mock("@orchestrator/until", () => ({ until: async (check: () => boolean) => void check() }));
vi.mock("@modules/calibrate-drift/tile-matcher", () => ({
  createTileMatcher: () => ({
    close: () => void ctl.closed++,
    matchMs: () => ({ L: null, R: null }),
    async match(_asks: Record<Eye, MatchAsk>, { frames, tiles }: { frames: number; tiles: boolean }) {
      await ctl.gate;
      const of = (eye: Eye): TileMatchAnswer => {
        if (!ctl.seen) return { epoch: 1, frame: null, tiles: [] };
        const raw = ctl.mirrors[eye], d = ctl.truth[eye];
        const at = { x: C.x + F * Math.tan(raw.x + d.x), y: C.y + F * Math.tan(raw.y + d.y) };
        const lattice = (p: number, reach: number) => [-2, -1, 0, 1, 2].map(k => 20 * (Math.round(p / 20) + k)).filter(v => Math.abs(v - p) < reach);
        return {
          epoch: 1, frame: { at, score: 0.9, second: 0.1 },
          tiles: tiles ? lattice(at.y, 30).flatMap(y => lattice(at.x, 40).map(x => ({
            id: (y / 20) * 10_000 + x / 20, wide: { x, y }, score: 0.95,
            fovea: { x: 200 + ctl.zoom[eye] * (x - at.x + ctl.turn * (y - at.y)), y: 150 + ctl.zoom[eye] * (y - at.y - ctl.turn * (x - at.x)) },
          }))) : [],
        };
      };
      const all = (eye: Eye) => Array.from({ length: frames }, () => of(eye));
      return { L: all("L"), R: all("R") };
    },
  }),
}));

import calibrateDriftSession from "@modules/calibrate-drift/session";

let node: MotionNode, motion: FakeMotion;
const eyePose = (angles: P) => {
  const own = { d: { x: 0, y: 0 }, volts: { x: 0, y: 0 }, angles, rate: { x: 0, y: 0 } };
  return { ...own, held: true, mirror: own };
};
const stand = () => motion.setPose({ controllerUs: 0, left: eyePose(ctl.mirrors.L), right: eyePose(ctl.mirrors.R) } as never);

beforeEach(() => {
  ctl.updates.length = ctl.closed = ctl.servo.running = 0;
  ctl.seen = true;
  ctl.turn = 0;
  ctl.zoom = { L: ZOOM, R: ZOOM };
  ctl.records = {};
  ctl.saved.mockClear();
  node = new MotionNode({ open: () => (motion = makeFakeMotion()) as unknown as Motion });
  setMotionNodeForTest(node);
  const device = makeFakeDevice();
  node.bindController(device as never);
  setActiveController(device as never);
});
afterEach(() => {
  setActiveController(null);
  setMotionNodeForTest(null);
});

const fit = { expansions: [], parameters: {} };
const linear = (k: number) => ({ ...fit, predict: ({ x, y }: P) => ({ x: x * k, y: y * k }) });
const UPRIGHT = { ...fit, predict: () => Object.fromEntries([1, 0, 0, 0, 1, 0, 0, 0, 1].map((v, i) => [String(i), v])) };

async function open({ intrinsic = true } = {}) {
  const lease = (serial: string) => ({ camera: { vendor: "v", model: "m", serial, getFeatureInt: (f: string) => (f === "Width" ? 400 : 300) }, release: () => {} });
  const eye = { V2A: linear(0.001), A2V: linear(1000), A2H: UPRIGHT };
  ctl.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    inputs: { LE: eye, RE: eye, CI: { undistort: null }, config: { ...ctl.records.abc } },
    configPath: ["triples", "abc"],
    undistort: intrinsic ? {
      calibration: {}, focal: { x: F, y: F },
      angular: (pts: P[]) => pts.map(p => ({ x: Math.atan((p.x - C.x) / F), y: Math.atan((p.y - C.y) / F) })),
      position: (pts: P[]) => pts.map(p => ({ x: C.x + F * Math.tan(p.x), y: C.y + F * Math.tan(p.y) })),
    } : null,
    magnification: { L: ZOOM, R: ZOOM }, zoomOverride: null, baselineMm: 200,
  };
  const broker = { connect: () => ({ shmName: "/c", spec: { channels: 4, bytesPerFrame: 1 } }), disconnect: () => {} };
  const session = calibrateDriftSession();
  const [a, b] = createEndpointPair();
  const server = new Channel(a), client = new Channel(b);
  session.attach(server);
  session.subscribe(server);
  session.open();
  const tele: Record<string, unknown> = {};
  client.on(topic.telemetry("calibrate-drift"), (p: Record<string, unknown>) => Object.assign(tele, p));
  for (let i = 0; i < 10; i++) await flush();
  motion.follow.mockImplementation(((eye: string, target: { angles: P[] }) => {
    if (eye !== "both") return;
    ctl.mirrors = { L: target.angles[0]!, R: target.angles[1]! };
    stand();
  }) as never);
  stand();
  await vi.waitFor(() => expect(tele.mirror).toBeTruthy());
  const call = (cmd: string, arg?: unknown) => client.request(topic.command("calibrate-drift", cmd), arg);
  const listed = () => Object.fromEntries((session as unknown as { commandList(): { name: string; unavailable: string | null; moves?: boolean }[] }).commandList().map(c => [c.name, c]));
  return { call, listed, cal: () => tele.selfCalibration as SelfCalibration, tele };
}

const FAST = { cols: 3, rows: 3, rangeX: 0.1, rangeY: 0.08 };

describe("self-calibration in the drift app", () => {
  it("holds the mirrors, writes nothing, hands them back, and saves on apply", async () => {
    const h = await open();
    expect(ctl.servo.running).toBe(1);
    expect(h.listed().selfCalibrate).toMatchObject({ unavailable: null, moves: true });

    let release!: () => void;
    ctl.gate = new Promise(resolve => (release = resolve));
    const run = h.call("selfCalibrate", FAST);
    await vi.waitFor(() => expect(h.cal()?.phase).toBe("running"));
    expect(ctl.servo.running).toBe(0);
    await expect(h.call("updateDrift", { role: "ALL" })).rejects.toThrow("self-calibration");
    await expect(h.call("clearDrift", { role: "ALL" })).rejects.toThrow("self-calibration");
    release();
    expect(await run).toMatchObject({ sampled: 9, skipped: 0, fault: null });
    expect(ctl.servo.running).toBe(1);
    expect(ctl.closed).toBe(1);
    expect(ctl.updates).toEqual([]);
    // An accessory may measure and read, but only the operator changes how the apps steer.
    expect(Object.keys(h.listed()).sort()).toEqual(["follow", "getDrift", "selfCalibrate", "stopSequence"]);

    const applied = await h.call("applyDrift") as Record<Eye, P & { roll: number }>;
    expect((applied.L.x + applied.R.x) / 2).toBeCloseTo(1.5e-3, 5);
    expect(applied.L.y).toBeCloseTo(1e-3, 5);
    expect(applied.R.y).toBeCloseTo(-2e-3, 5);
    expect(applied.L.roll).toBeCloseTo(0, 5);
    expect(ctl.updates).toEqual([{ path: "triples/abc", patch: { drift_l: applied.L, drift_r: applied.R } }]);
    await vi.waitFor(() => expect(h.cal().applied).toBe(true));
    expect(await h.call("getDrift")).toMatchObject({ saved: applied });

    await h.call("clearDrift", { role: "ALL" });
    expect(ctl.updates.at(-1)!.patch).toEqual({ drift_l: null, drift_r: null });
    await vi.waitFor(() => expect(h.cal().applied).toBe(false));
  });

  it("ends when the output goes off, and moves nothing once it is back", async () => {
    const h = await open();
    let release!: () => void;
    ctl.gate = new Promise(resolve => (release = resolve));
    const run = expect(h.call("selfCalibrate", FAST)).rejects.toThrow("switched off");
    await vi.waitFor(() => expect(h.cal()?.phase).toBe("running"));
    await expect(h.call("follow")).rejects.toThrow("self-calibration");
    await node.operator(false);
    await node.operator(true);
    const [follows, links] = [motion.follow.mock.calls.length, motion.linkSetpoint.mock.calls.length];
    release();
    await run;
    await vi.waitFor(() => expect(h.tele.motion_status).toMatchObject({ kind: "waiting" }));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect([motion.follow.mock.calls.length, motion.linkSetpoint.mock.calls.length]).toEqual([follows, links]);
    expect(await h.call("selfCalibrate", FAST)).toMatchObject({ sampled: 9 });
  });

  it("saves pan and tilt and leaves a saved roll alone when field and images turn differently", async () => {
    ctl.turn = 6e-3;
    ctl.records.abc = { drift_l: { x: 0, y: 0, roll: 5e-3 }, drift_r: { x: 0, y: 0 } };
    const h = await open();
    expect(await h.call("selfCalibrate", FAST)).toMatchObject({ fault: null, estimate: { rollL: { verdict: "inconsistent" }, rollR: { verdict: "inconsistent" } } });
    await vi.waitFor(() => expect(h.cal().phase).toBe("idle"));
    expect(h.cal().applies).toEqual(["gaze", "tiltL", "tiltR"]);
    await h.call("applyDrift");
    const { drift_l, drift_r, ...rest } = ctl.updates.at(-1)!.patch as Record<string, P & { roll?: number }>;
    expect(rest).toEqual({});
    expect(drift_l).toEqual({ x: expect.closeTo(1.5e-3, 4), y: expect.closeTo(1e-3, 4), roll: 5e-3 });
    expect(drift_r).toEqual({ x: expect.closeTo(1.5e-3, 4), y: expect.closeTo(-2e-3, 4) });
  });

  it("stores the magnification the scene shows, also with what is saved after it", async () => {
    ctl.zoom = { L: 5.9, R: 6.05 };
    for (const serial of ["L", "R"]) {
      const id = (serial === "L" ? "a" : "b").repeat(32);
      ctl.records[id] = { id, inner: { kind: "extrinsic", dataset: [{}] }, outer: { created: "2026-01-01", associations: [{ cameraKey: `v_m_${serial}` }] } };
    }
    const h = await open();
    await h.call("selfCalibrate", FAST);
    const near = (v: number) => expect.closeTo(v, 3);
    await vi.waitFor(() => expect(h.cal().phase).toBe("idle"));
    expect(h.cal().magnification).toMatchObject({ L: { stored: ZOOM, value: near(5.9), applies: true }, R: { stored: ZOOM, value: near(6.05), applies: true } });
    await h.call("applyDrift");
    await vi.waitFor(() => expect(h.cal().magnification!.L.stored).toEqual(near(5.9)));
    await h.call("clearDrift", { role: "ALL" });
    expect(ctl.saved).toHaveBeenCalledTimes(2);
    for (const [results] of ctl.saved.mock.calls as [{ magnification: number }[]][]) {
      expect(results[0]!.magnification).toBeCloseTo(5.9, 3);
      expect(results[1]!.magnification).toBeCloseTo(6.05, 3);
    }
  });

  it("leaves a magnification it shows as too far off", async () => {
    ctl.zoom = { L: 5.5, R: 6.05 };
    const h = await open();
    await h.call("selfCalibrate", FAST);
    await vi.waitFor(() => expect(h.cal().phase).toBe("idle"));
    expect(h.cal().magnification).toMatchObject({ L: { pinned: true, applies: false }, R: { applies: true } });
    await h.call("applyDrift");
    await vi.waitFor(() => expect(h.cal().applied).toBe(true));
    expect(ctl.triple).toMatchObject({ magnification: { L: ZOOM, R: expect.closeTo(6.05, 3) } });
  });

  it("a scene without texture ends with every pose skipped and nothing to save", async () => {
    ctl.seen = false;
    const h = await open();
    expect(await h.call("selfCalibrate", FAST)).toMatchObject({ sampled: 0, skipped: 9, fault: { code: "drift_unobservable" } });
    await expect(h.call("applyDrift")).rejects.toThrow();
    expect(ctl.updates).toEqual([]);
  });

  it("is not offered without the wide camera's intrinsics", async () => {
    const h = await open({ intrinsic: false });
    expect(h.listed().selfCalibrate!.unavailable).toContain("intrinsic");
    await expect(h.call("selfCalibrate", FAST)).rejects.toThrow("intrinsic");
    expect(ctl.servo.running).toBe(1);
  });
});
