// calibrate-extrinsic drives the mirrors in raw volts through one motion
// lease: the CAL servo steers it, FIN rests it, PRV follows the preview pose,
// a capture pairs each eye's frame with the modelled mirror pose at the
// middle of the frame's exposure, and idle releases it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Motion, Pose } from "core/Motion";
import { ConnectorError } from "@lib/connector/types";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { MotionNode, setMotionNodeForTest, type MotionLease } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { hostNowNs } from "@orchestrator/time-align";
import { fakeConnectors } from "./helpers/fake-connectors";
import { createEndpointPair, flush } from "./fake-endpoint";
import { makeFakeDevice, makeFakeMotion, settle, type FakeMotion } from "./helpers/fake-device";

type P = { x: number; y: number };

const h = vi.hoisted(() => ({
  servo: null as null | { motion: unknown; stopped: boolean; restarts: number },
  writes: [] as Array<{ path: string; value: unknown }>,
  frameTs: { L: 5_000n, R: null } as Record<"L" | "R", bigint | null | undefined>,
  fit: null as unknown,
  /** Where the platform holds the rig, how far the mirrors reach, and where the marker is hidden. */
  world: { pan: 0, tilt: 0, reach: Infinity, hidden: (_pan: number, _tilt: number) => false },
  detected: null as null | (() => void),
  saved: vi.fn(async (_results: unknown[]) => ({})),
}));

const lease = (serial: string) => ({ camera: { serial, vendor: "v", model: "m", pixel_format: "Mono8", getFeatureInt: () => 16 }, release: () => {} });

vi.mock("@orchestrator/registry", () => ({
  matchTriple: async () => ({ L: lease("L"), C: lease("C"), R: lease("R") }),
  retryUntil: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@orchestrator/calibration", () => ({
  loadIntrinsic: async () => ({ undistort: { angular: (pts: P[]) => pts, position: (pts: P[]) => pts } }),
  fitExtrinsicRegression: async () => h.fit,
  tripleConfigPath: async () => ["triples", "hash"],
}));
const beyondReach = () => Math.max(0, Math.max(Math.abs(h.world.pan), Math.abs(h.world.tilt)) - h.world.reach);

vi.mock("@orchestrator/marker-servo", () => ({
  startMarkerServo: (o: { lease: unknown }) => {
    const servo = { motion: o.lease, stopped: false, restarts: 0 };
    const slot = { engaged: false, value: null, engage: () => {}, release: () => {} };
    h.servo = servo;
    return {
      refresh: () => {},
      restart: () => void servo.restarts++,
      override: { L: slot, R: slot },
      atLimit: () => beyondReach() > 0,
      stop: () => {
        servo.stopped = true;
      },
    };
  },
}));
vi.mock("@orchestrator/marker-calibration", () => {
  const tracker = (role: string) => ({
    get target() {
      return h.world.hidden(h.world.pan, h.world.tilt) ? null : { img_pts: [{ x: 1, y: 1 }], obj_pts: [{ x: 0, y: 0, z: 0 }] };
    },
    /** The simulated servo centres the marker as far as the mirrors reach. */
    get centerRelative() {
      return { x: beyondReach() / 10, y: 0 };
    },
    centerAbsolute: { x: 0.1, y: 0.2 },
    otherTargets: [],
    get detectedAtNs() {
      const ts = h.frameTs[role as "L" | "R"];
      return ts === undefined ? hostNowNs() : ts;
    },
  });
  return {
    createTrackerTriple: () => ({ L: tracker("L"), C: tracker("C"), R: tracker("R") }),
    bindDetections: (_t: unknown, _taps: unknown, cb: () => void) => { h.detected = cb; cb(); },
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
  const session = calibrateExtrinsicSession();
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
  const telemetry: Record<string, any> = {};
  client.on(topic.telemetry("calibrate-extrinsic"), patch => Object.assign(telemetry, patch));
  return {
    session,
    telemetry,
    call: (cmd: string, arg?: unknown) => client.request(topic.command("calibrate-extrinsic", cmd), arg),
  };
}

describe("calibrate-extrinsic actuation", () => {
  it("leases both mirrors in raw volts and hands the lease to the CAL servo", async () => {
    await setup();
    expect(node.owners()).toEqual({ L: "calibrate-extrinsic", R: "calibrate-extrinsic" });
    expect(motion.setCalibration).toHaveBeenLastCalledWith(expect.objectContaining({ id: "identity", eyeModels: ["identity", "identity"] }));
    expect((h.servo!.motion as MotionLease).owner).toBe("calibrate-extrinsic");
  });

  it.each([["follow", undefined], ["pidOverrideL", { value: { x: 0, y: 0 } }], ["setStep", { step: "CAL" }]])("after a halt the servo goes on only with %s", async (command, arg) => {
    const { telemetry, call } = await setup();
    const servo = h.servo!;
    const starts = () => servo.restarts + (h.servo === servo ? 0 : 1);
    await node.operator(false);
    await vi.waitFor(() => expect(telemetry.motion_status).toMatchObject({ kind: "halted", text: "halted" }));
    await expect(call("follow")).rejects.toThrow("switched off");
    await node.operator(true);
    await vi.waitFor(() => expect(telemetry.motion_status).toMatchObject({ kind: "waiting" }));
    await call("setTargetId", { role: "L", id: 5 });
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(starts()).toBe(0);
    await call(command, arg);
    expect(starts()).toBe(1);
    await vi.waitFor(() => expect(telemetry.motion_status).toBeNull());
  });

  it("opened with the output off, starts no servo until it is told to follow", async () => {
    h.servo = null;
    await node.operator(false);
    const { telemetry, call } = await setup();
    await node.operator(true);
    await vi.waitFor(() => expect(telemetry.motion_status).toMatchObject({ kind: "waiting" }));
    expect(h.servo).toBeNull();
    await expect(call("capture")).rejects.toThrow("wait for a command");
    await call("follow");
    expect(h.servo).not.toBeNull();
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
    const { call, telemetry } = await setup();
    motion.setPose({ controllerUs: 0, left: eye({ x: 0, y: 0 }, { x: 0, y: 0 }), right: eye({ x: 0, y: 0 }, { x: 0, y: 0 }) });
    for (let i = 0; i < 10; i++) await call("capture");
    await call("finalize");
    expect(h.servo!.stopped).toBe(true);
    expect(motion.halt).toHaveBeenCalled();

    await call("setStep", { step: "PRV" });
    await call("setPreviewTarget", { p: { x: 0.1, y: -0.2 } });
    expect(motion.follow).toHaveBeenLastCalledWith("both", { volts: [{ x: 1, y: -2 }, { x: 1, y: -2 }] });

    await node.operator(false);
    motion.follow.mockClear();
    await node.operator(true);
    await vi.waitFor(() => expect(telemetry.motion_status).toMatchObject({ kind: "waiting" }));
    expect(motion.follow).not.toHaveBeenCalled();
    await call("setPreviewTarget", { p: { x: 0.2, y: 0 } });
    expect(motion.follow).toHaveBeenLastCalledWith("both", { volts: [{ x: 2, y: 0 }, { x: 2, y: 0 }] });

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

describe("platform sequences", () => {
  type Moves = Array<[number, number]>;
  const HOME: [number, number] = [0, 0];

  async function rig(options: { reach?: number; hidden?: (pan: number, tilt: number) => boolean; peers?: Record<string, Record<string, (args: any) => unknown>> } = {}) {
    h.world = { pan: 0, tilt: 0, reach: options.reach ?? Infinity, hidden: options.hidden ?? (() => false) };
    h.frameTs = { L: undefined, R: undefined };
    const { session, telemetry, call } = await setup();
    motion.setPose({ controllerUs: 0, left: eye({ x: 0, y: 0 }, { x: 0, y: 0 }), right: eye({ x: 0, y: 0 }, { x: 0, y: 0 }) });
    const moves: Moves = [];
    const stop = vi.fn();
    const table = {
      moveTo: ({ pan, tilt }: { pan: number; tilt: number }) => {
        moves.push([pan, tilt]);
        Object.assign(h.world, { pan, tilt });
      },
      stop,
    };
    const accessories = fakeConnectors(options.peers ?? { table });
    session.connectors = accessories.connectors;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    setInterval(() => h.detected!(), 50);
    /** Runs a command to its end over simulated time. */
    const run = async (command: string, args?: unknown) => {
      let outcome: { value?: any; code?: string } | null = null;
      session.invokeCommand(command, args, { signal: new AbortController().signal, progress: () => {} }).then(
        value => { outcome = { value }; }, error => { outcome = { code: error.code }; });
      while (!outcome) await vi.advanceTimersByTimeAsync(50);
      return outcome as { value?: any; code?: string };
    };
    const samples = () => (h.writes.at(-1)?.value as unknown[] | undefined)?.length ?? 0;
    return { accessories, table, moves, stop, run, samples, session, telemetry, call };
  }

  afterEach(() => {
    vi.useRealTimers();
    h.world = { pan: 0, tilt: 0, reach: Infinity, hidden: () => false };
    h.frameTs = { L: 5_000n, R: null };
  });

  it("names why a sample was not taken", async () => {
    const { run, samples } = await rig({ reach: 3 });
    expect(await run("capture")).toEqual({ value: { samples: 1 } });
    h.world.pan = 4;
    expect(await run("capture")).toEqual({ code: "servo_at_limit" });
    h.world.hidden = () => true;
    expect(await run("capture")).toEqual({ code: "no_marker" });
    expect(samples()).toBe(1);
  });

  it("finds the box from the servo limit, a lost marker and the platform's own limit", async () => {
    const { table, run, moves, accessories, telemetry } = await rig({ reach: 3, hidden: (pan) => pan < -2 });
    accessories.join("table", { ...table, limits: () => ({ pan: [-10, 10], tilt: [-1, 10] }) });
    expect(await run("findLimits", {})).toEqual({ value: { pan: [-2, 3], tilt: [-1, 3] } });
    expect(moves.at(-1)).toEqual(HOME);
    expect(telemetry.sequence).toMatchObject({ phase: "idle", box: { pan: [-2, 3], tilt: [-1, 3] } });
  });

  it("captures a serpentine grid in small moves and skips the point where the marker is lost", async () => {
    const { run, moves, samples, telemetry } = await rig({ reach: 2 });
    await run("findLimits", {});
    h.world.hidden = (pan, tilt) => pan === 0 && tilt === 2;
    moves.length = 0;
    const { value } = await run("runZigzag", { cols: 3, rows: 2 });
    expect(value).toEqual({
      captured: 5,
      skipped: [{ index: 5, pan: 0, tilt: 2, fault: { code: "no_marker", message: expect.any(String) } }],
    });
    expect(samples()).toBe(5);
    expect(telemetry.sequence.grid).toMatchObject({ cols: 3, rows: 2 });
    expect(telemetry.sequence.grid.points.map((p: any) => p.fault?.code ?? p.state)).toEqual(["sampled", "sampled", "sampled", "sampled", "no_marker", "sampled"]);
    expect(await run("runZigzag", { cols: 21, rows: 20 })).toEqual({ code: "invalid_args" });
    let from = HOME;
    for (const to of moves) {
      const home = to[0] === 0 && to[1] === 0;
      if (!home) expect(Math.max(Math.abs(to[0] - from[0]), Math.abs(to[1] - from[1]))).toBeLessThanOrEqual(1);
      from = to;
    }
  });

  it("ends with peer_gone when the platform drops and keeps the samples", async () => {
    const { run, samples, accessories, telemetry, moves, table } = await rig({ reach: 1 });
    await run("findLimits", {});
    moves.length = 0;
    const { moveTo } = table;
    accessories.join("table", { moveTo: (args) => {
      if (samples() === 2) return new Promise(() => accessories.leave("table"));
      return moveTo(args);
    } });
    expect(await run("runZigzag", { cols: 2, rows: 2 })).toEqual({ code: "peer_gone" });
    expect(samples()).toBe(2);
    expect(telemetry.sequence).toMatchObject({ phase: "idle", lastFault: { code: "peer_gone" } });
  });

  it("stops on request: the platform is stopped, samples stay and a second sequence was refused meanwhile", async () => {
    const { run, samples, stop, session } = await rig({ reach: 1 });
    expect(await run("runZigzag", { cols: 2, rows: 2 })).toEqual({ code: "no_box" });
    await run("findLimits", {});
    const zigzag = run("runZigzag", { cols: 4, rows: 4 });
    while (samples() < 3) await vi.advanceTimersByTimeAsync(20);
    await expect(session.invokeCommand("findLimits", {})).rejects.toMatchObject({ code: "busy" });
    const stopping = run("stopSequence");
    expect(await zigzag).toEqual({ code: "stopped" });
    await stopping;
    expect(stop).toHaveBeenCalledOnce();
    expect(samples()).toBeLessThan(6);
  });

  it("ends when the mirror output goes off, keeps its samples and starts again on command", async () => {
    const { run, samples, stop } = await rig({ reach: 1 });
    await run("findLimits", {});
    const zigzag = run("runZigzag", { cols: 4, rows: 4 });
    while (samples() < 3) await vi.advanceTimersByTimeAsync(20);
    await node.operator(false);
    expect(await zigzag).toEqual({ code: "halted" });
    expect(stop).toHaveBeenCalledOnce();
    const kept = samples();
    expect(kept).toBeGreaterThanOrEqual(3);
    expect(await run("runZigzag", { cols: 2, rows: 2 })).toEqual({ code: "halted" });
    await node.operator(true);
    expect(await run("runZigzag", { cols: 2, rows: 2 })).toMatchObject({ value: { captured: 4 } });
    expect(samples()).toBe(kept + 4);
  });

  it("ends when the platform stops answering instead of skipping every point left", async () => {
    const { run, accessories, table, stop, telemetry } = await rig({ reach: 1 });
    await run("findLimits", {});
    let calls = 0;
    accessories.join("table", { ...table, moveTo: () => { calls++; return new Promise(() => {}); } });
    expect(await run("runZigzag", { cols: 3, rows: 3 })).toEqual({ code: "timeout" });
    expect(calls).toBe(1);
    expect(stop).toHaveBeenCalledOnce();
    expect(telemetry.sequence).toMatchObject({ phase: "idle", lastFault: { code: "timeout" } });
    expect(telemetry.sequence.grid.points.every((p: any) => p.state === "pending")).toBe(true);
  });

  it("ends when the platform does not acknowledge a move", async () => {
    const { run, accessories, stop } = await rig({ reach: 1 });
    await run("findLimits", {});
    const invoke = accessories.connectors.invoke;
    const moves: unknown[] = [];
    accessories.connectors.invoke = ((command: string, args: unknown, options: any) => {
      if (command !== "table.moveTo") return invoke(command, args, options);
      moves.push(options);
      return Promise.reject(new ConnectorError("no_ack", "No acknowledgement."));
    }) as typeof invoke;
    expect(await run("runZigzag", { cols: 3, rows: 3 })).toEqual({ code: "no_ack" });
    expect(moves).toEqual([expect.objectContaining({ ackMs: 1_000, doneMs: 60_000 })]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each(["cancelled", "stopped", "stalled", "limit"])("a move that fails with %s ends the grid at that point", async (code) => {
    const { run, accessories, table, moves, samples, telemetry } = await rig({ reach: 1 });
    await run("findLimits", {});
    moves.length = 0;
    accessories.join("table", { ...table, moveTo: (to) => {
      if (samples() === 2) throw new ConnectorError(code, "The move ended.");
      return table.moveTo(to);
    } });
    expect(await run("runZigzag", { cols: 3, rows: 3 })).toEqual({ code });
    expect(samples()).toBe(2);
    expect(moves.slice(1)).not.toContainEqual(HOME);
    expect(telemetry.sequence.lastFault).toMatchObject({ code });
    expect(telemetry.sequence.grid.points.filter((p: any) => p.state === "skipped")).toEqual([]);
  });

  it("while finding the limits, only the platform's limit ends an arm; any other failed move ends the sequence", async () => {
    const { run, accessories, table, moves, telemetry } = await rig({ reach: 3 });
    let code = "limit";
    accessories.join("table", { ...table, moveTo: (to) => {
      if (to.pan > 2) throw new ConnectorError(code, "The move ended.");
      return table.moveTo(to);
    } });
    expect(await run("findLimits", {})).toEqual({ value: { pan: [-3, 2], tilt: [-3, 3] } });
    code = "cancelled";
    moves.length = 0;
    expect(await run("findLimits", {})).toEqual({ code });
    expect(moves).toEqual([HOME, [1, 0], [2, 0]]);
    expect(telemetry.sequence).toMatchObject({ box: null, lastFault: { code } });
  });

  it("refuses a step too small to walk", async () => {
    const { run } = await rig({ reach: 1 });
    await run("findLimits", {});
    for (const step of [0, 1e-7]) {
      expect(await run("findLimits", { step })).toEqual({ code: "invalid_args" });
      expect(await run("runZigzag", { cols: 2, rows: 2, step })).toEqual({ code: "invalid_args" });
    }
  });

  it("reaches a platform limit that is a whole number of steps", async () => {
    const { table, run, accessories } = await rig();
    accessories.join("table", { ...table, limits: () => ({ pan: [-0.3, 0.3], tilt: [-0.7, 0.7] }) });
    expect(await run("findLimits", { step: 0.1 })).toEqual({ value: { pan: [-0.3, 0.3], tilt: [-0.7, 0.7] } });
  });

  it("stops at once while the platform has not named its limits", async () => {
    const { table, run, accessories } = await rig();
    accessories.join("table", { ...table, limits: () => new Promise(() => {}) });
    const finding = run("findLimits", {});
    await vi.advanceTimersByTimeAsync(100);
    const from = Date.now();
    await run("stopSequence");
    expect(await finding).toEqual({ code: "stopped" });
    expect(Date.now() - from).toBeLessThan(500);
  });

  it("needs exactly one platform", async () => {
    const { run, accessories, table } = await rig({ peers: { strip: { show: () => null } } });
    expect(await run("findLimits", {})).toEqual({ code: "no_platform" });
    accessories.join("a", table);
    accessories.join("b", table);
    expect(await run("findLimits", {})).toEqual({ code: "ambiguous_platform" });
  });
});
