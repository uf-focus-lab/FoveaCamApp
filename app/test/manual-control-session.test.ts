// manual-control drives the mirrors through the motion node: each target
// change is one follow once the triple's motion calibration has landed, a
// split eye follows its pinned volts, a reconnect waits for the next steer, and
// idle releases the mirrors.

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Motion } from "core/Motion";
import { EDGE_SHARE } from "@lib/mirror-refusal";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { createEndpointPair, flush } from "./fake-endpoint";
import { makeFakeDevice, makeFakeMotion, settle, type FakeMotion } from "./helpers/fake-device";

const h = vi.hoisted(() => ({
  triple: null as unknown,
  loads: 0,
  pending: null as null | (() => void),
  expose: null as null | ((request: unknown) => () => void),
  poseReady: null as null | (() => boolean),
  snapshot: null as null | ((reset: boolean, indexed: boolean) => Record<string, any> | null),
  center: null as null | string,
  ends: [] as string[],
}));

/** 100 V per rad. */
const PLANNED = {
  volts: (a: { x: number; y: number }) => ({ x: a.x * 100, y: a.y * 100 }),
  angle: (v: { x: number; y: number }) => ({ x: v.x / 100, y: v.y / 100 }),
};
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
    return { tick: () => {}, setActive: () => {}, stop: async () => void h.ends.push("trigger") };
  },
}));
vi.mock("@orchestrator/store-hub", () => ({ read: async (_p: unknown, fallback: unknown) => fallback }));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: (deps: { snapshot: typeof h.snapshot; graphInputs: { center: string } }) => {
    h.snapshot = deps.snapshot;
    h.center = deps.graphInputs.center;
    return { build: () => {}, stop: async () => void h.ends.push("capture"), activeCapture: Promise.resolve() };
  },
  rawTripleShot: () => ({ raw: true }),
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, start: async () => true, stop: async () => void h.ends.push("recording") }),
}));
vi.mock("@lib/stereo", () => ({
  inverseTriangulate: (a: { x: number; y: number }) => ({ l: { x: a.x, y: a.y }, r: { x: -a.x, y: a.y } }),
  vergeToDistance: () => Infinity,
  createQMatrix: () => Object.assign([], { shape: [0] }),
  deriveFoveaIntrinsics: () => ({}),
}));

import { graphReport, setGraph } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import manualControlSession from "@modules/manual-control/session";

let node: MotionNode;
let motions: FakeMotion[];
const open: Array<() => Promise<void>> = [];
const motion = () => motions.at(-1)!;

function setup(undistort: object | null = null) {
  const lease = (serial: string) => ({
    camera: { serial, getFeatureInt: () => 16 },
    release: () => {},
  });
  const identity = { L: (v: unknown) => v, R: (v: unknown) => v, C: () => ({ x: 0, y: 0 }) };
  h.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    conv: { A2V: identity, V2A: identity, A2H: identity, A2P: identity },
    planned: { L: PLANNED, R: PLANNED },
    undistort,
    baselineMm: 60,
    configPath: [],
  };
  const session = manualControlSession();
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  const client = new Channel(b);
  const telemetry: Record<string, unknown> = {};
  client.on(topic.telemetry("manual-control"), (patch: Record<string, unknown>) => Object.assign(telemetry, patch));
  session.attach(server);
  session.subscribe(server);
  session.open();
  open.push(async () => {
    session.releaseResources();
    await session.drained();
  });
  const call = (cmd: string, arg?: unknown) => client.request(topic.command("manual-control", cmd), arg);
  const set = (key: string, value: unknown) => client.emit(topic.setState("manual-control"), { key, value });
  return { session, server, call, telemetry, set };
}

async function ready() {
  for (let i = 0; i < 20; i++) await flush();
  await settle();
}

/** The rows of real nodes; services have no epoch. */
const declared = () => graphReport().filter(({ epoch }) => epoch);

beforeEach(() => {
  setGraph(memoryGraph());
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
  h.ends = [];
});

afterEach(async () => {
  for (const close of open.splice(0)) await close();
  setActiveController(null);
  setMotionNodeForTest(null);
  expect(declared()).toEqual([]);
});

describe("manual-control actuation", () => {
  it("links each fovea node to its eye's mirror pose and unlinks it before the node goes", async () => {
    setup();
    await ready();
    expect(motion().linkPose.mock.calls).toEqual([
      ["L", "camera/L/undistort"],
      ["R", "camera/R/undistort"],
    ]);
    const alive: boolean[] = [];
    for (const { value } of motion().linkPose.mock.results)
      (value as Mock).mockImplementation(() => alive.push(declared().some(({ kind }) => kind === "undistort")));
    for (const close of open.splice(0)) await close();
    expect(alive).toEqual([true, true]);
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

  /** The node reads the lanes' limits at most every 0.2 s. */
  const range = async (L: number, R = L) => {
    motion().probe.mockReturnValue({ loop: {}, lanes: [L, R].map((rangeVolts) => ({ limits: { rangeVolts, slewVoltsPerMs: 8 } })) } as never);
    await new Promise((r) => setTimeout(r, 250));
  };

  /** Where an eye of `range` volts is held; an angle is a hundredth of its volts here. */
  const edge = (range: number) => EDGE_SHARE * range;

  it("stops a dragged split eye at the lane's range", async () => {
    const { call } = setup();
    await ready();
    await range(5);
    await call("steer", { mode: "angle", value: { x: 0.01, y: 0 } });
    motion().follow.mockClear();
    await call("splitEye", { side: "l", volt: { x: 9, y: -6 } });
    expect(motion().follow.mock.calls[0]).toEqual(["L", { volts: { x: edge(5), y: -edge(5) } }]);
  });

  it("takes an eye past its range to its edge, says how far short, and moves the other one on", async () => {
    const { call, telemetry } = setup();
    await ready();
    await range(10, 40);
    motion().follow.mockClear();
    await call("steer", { mode: "angle", value: { x: 0.3, y: 0.05 } });
    expect(motion().follow.mock.calls).toEqual([
      ["L", { volts: { x: edge(10), y: 5 } }],
      ["R", { angles: { x: -0.3, y: 0.05 } }],
    ]);
    await flush();
    expect(telemetry.short).toEqual({ L: expect.closeTo(0.3 - edge(10) / 100, 9), R: null });
    await call("steer", { mode: "angle", value: { x: 0.05, y: 0 } });
    expect(motion().follow).toHaveBeenLastCalledWith("both", { angles: [{ x: 0.05, y: 0 }, { x: -0.05, y: 0 }] });
    await flush();
    expect(telemetry.short).toEqual({ L: null, R: null });
  });

  it("shows no shortfall for an eye that stands since a halt, until it is sent again", async () => {
    const { call, telemetry } = setup();
    await ready();
    await range(10);
    await call("steer", { mode: "angle", value: { x: 0.3, y: 0 } });
    await flush();
    expect(telemetry.short).toEqual({ L: expect.closeTo(0.3 - edge(10) / 100, 9), R: expect.closeTo(0.3 - edge(10) / 100, 9) });
    await node.operator(false);
    await flush();
    expect(telemetry.short).toEqual({ L: null, R: null });
    await node.operator(true);
    await range(12); // judged again: no eye is woken
    await flush();
    expect(telemetry.short).toEqual({ L: null, R: null });
    await call("splitEye", { side: "l", volt: { x: 1, y: 0 } });
    await flush();
    expect(telemetry.short).toEqual({ L: null, R: null });
    await call("steer", { mode: "angle", value: { x: 0.3, y: 0 } });
    await flush();
    expect(telemetry.short).toEqual({ L: expect.closeTo(0.3 - edge(12) / 100, 9), R: expect.closeTo(0.3 - edge(12) / 100, 9) });
  });

  it("judges the targets again when the profile in use has another range", async () => {
    const { call, telemetry } = setup();
    await ready();
    await range(40);
    await call("steer", { mode: "angle", value: { x: 0.3, y: 0 } });
    await call("splitEye", { side: "r", volt: { x: 20, y: 0 } });
    motion().follow.mockClear();
    await range(10);
    await vi.waitFor(() => expect(motion().follow.mock.calls).toEqual([["L", { volts: { x: edge(10), y: 0 } }], ["R", { volts: { x: edge(10), y: 0 } }]]));
    await flush();
    expect(telemetry.short).toEqual({ L: expect.closeTo(0.3 - edge(10) / 100, 9), R: expect.closeTo(0.2 - edge(10) / 100, 9) });
    await range(40);
    await vi.waitFor(() => expect(motion().follow.mock.calls.slice(2)).toEqual([["L", { angles: { x: 0.3, y: 0 } }], ["R", { volts: { x: 20, y: 0 } }]]));
  });

  it("takes a patch of the pins or the aim as the command it stands for", async () => {
    const { session, call } = setup();
    await ready();
    await range(5);
    await call("steer", { mode: "angle", value: { x: 0.01, y: 0 } });
    motion().follow.mockClear();
    const revision = () => (session.agentSnapshot() as { revision: number }).revision;
    expect(session.agentPatchState({ "pins.l": { x: 9, y: -6 } }, revision())).toMatchObject({ set: { "pins.l": { x: edge(5), y: -edge(5) } } });
    expect(motion().follow.mock.calls[0]).toEqual(["L", { volts: { x: edge(5), y: -edge(5) } }]);
    session.agentPatchState({ "aim.angle.x": 0.02 }, revision());
    expect(motion().follow).toHaveBeenLastCalledWith("both", { angles: [{ x: 0.02, y: 0 }, { x: -0.02, y: 0 }] });
    expect(session.state.pins).toEqual({ l: null, r: null });
  });

  it("opens with what was set while it was closed, in the order it was set, within the range", async () => {
    const { session, server, call } = setup();
    await ready();
    await range(10);
    await call("splitEye", { side: "r", volt: { x: 3, y: 0 } });
    const reopen = async (...patches: Record<string, unknown>[]) => {
      session.releaseResources();
      await session.drained();
      for (const patch of patches) session.agentPatchState(patch, (session.agentSnapshot() as { revision: number }).revision);
      motion().follow.mockClear();
      session.subscribe(server);
      session.open();
      await ready();
      await vi.waitFor(() => expect(motion().follow).toHaveBeenCalled());
      return motion().follow.mock.calls;
    };
    const aim = (x: number) => ({ "aim.angle.x": x }), pin = { "pins.l": { x: 50, y: 0 } };
    const pinned = ["L", { volts: { x: edge(10), y: 0 } }];
    expect(await reopen(pin)).toEqual([pinned, ["R", { volts: { x: 3, y: 0 } }]]);
    expect(await reopen(aim(0.05), pin)).toEqual([pinned, ["R", { angles: { x: -0.05, y: 0 } }]]);
    expect(await reopen()).toEqual([pinned, ["R", { angles: { x: -0.05, y: 0 } }]]);
    expect(await reopen(pin, aim(0.06))).toEqual([["both", { angles: [{ x: 0.06, y: 0 }, { x: -0.06, y: 0 }] }]]);
    expect(session.state.pins).toEqual({ l: null, r: null });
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

  /** Several of the lease's looks for a new controller or calibration. */
  const looks = () => new Promise((r) => setTimeout(r, 150));
  function connect() {
    const device = makeFakeDevice();
    node.bindController(device as never);
    setActiveController(device as never);
    return device;
  }

  it.each([["at once", 0], ["after the controller's own lease ran out", 400]])("stands after a lost link, reconnected %s, until the next steer", async (_when, gapMs) => {
    const { call, telemetry } = setup();
    await ready();
    await call("steer", { mode: "angle", value: { x: 0.2, y: 0.1 } });
    await node.unbindController();
    setActiveController(null);
    await new Promise((r) => setTimeout(r, gapMs));
    const device = connect();
    await looks();
    expect(h.loads).toBe(2);
    expect(motion().setCalibration).toHaveBeenLastCalledWith(CALIBRATION);
    expect(motion().follow).not.toHaveBeenCalled();
    expect(device.enable).not.toHaveBeenCalled();
    expect(telemetry.motion_status ?? null).toBeNull();

    await call("steer", { mode: "angle", value: { x: 0.3, y: 0.1 } });
    expect(motion().follow).toHaveBeenLastCalledWith("both", { angles: [{ x: 0.3, y: 0.1 }, { x: -0.3, y: 0.1 }] });
    await vi.waitFor(() => expect(device.enable).toHaveBeenCalledOnce());
  });

  it("aims at the first controller that connects while it is open", async () => {
    await node.unbindController();
    setActiveController(null);
    const { call } = setup();
    await ready();
    await call("steer", { mode: "angle", value: { x: 0.2, y: 0.1 } });
    connect();
    await looks();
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
    await vi.waitFor(() => expect(telemetry.motion_status).toBeNull());
    expect(motion().follow).not.toHaveBeenCalled();
    expect(h.poseReady!()).toBe(false);
    await call("steer", { mode: "angle", value: { x: 0.2, y: 0 } });
    await flush();
    expect(motion().follow).toHaveBeenLastCalledWith("both", { angles: [{ x: 0.2, y: 0 }, { x: -0.2, y: 0 }] });
  });

  it("one eye steered after the output was off leaves the other at rest", async () => {
    const { call } = setup();
    await ready();
    for (const side of ["l", "r"]) await call("splitEye", { side, volt: { x: 4, y: 0 } });
    await node.operator(false);
    await node.operator(true);
    motion().follow.mockClear();
    await call("splitEye", { side: "l", volt: { x: 5, y: 0 } });
    await flush();
    expect(motion().follow).toHaveBeenLastCalledWith("L", { volts: { x: 5, y: 0 } });
    expect(motion().follow.mock.calls.filter(([eye]) => eye !== "L")).toEqual([]);
    await call("steer", { mode: "angle", value: { x: 0.2, y: 0 } });
    expect(motion().follow).toHaveBeenLastCalledWith("both", expect.anything());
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
    session.releaseResources();
    await session.drained();
    expect(node.owners()).toEqual({ L: null, R: null });
    expect(motion().halt).toHaveBeenCalled();
    expect(node.calibrationId).toBe("identity");
  });
});

describe("manual-control visits", () => {
  const lens = { calibration: { sensor_size: { width: 16, height: 16 } }, sensor_size: { width: 16, height: 16 }, focal: 9,
    position: ([{ x, y }]: { x: number; y: number }[]) => [{ x: x * 10, y: y * 10 }], angular: () => [{ x: 0.4, y: 0 }] };
  const leave = async (session: { unsubscribe(server: never): void; drained(): Promise<void> }, server: unknown) => {
    session.releaseResources();
    await session.drained();
  };

  it("a capture keeps both mirrors' poses, and is refused without the center calibration", async () => {
    const { call, set } = setup(lens);
    await ready();
    expect(h.center).toBe("camera/C/undistort");
    set("cap_stack", 3);
    await call("splitEye", { side: "l", volt: { x: 4, y: 0 } });
    motion().poseAt.mockReturnValue({ left: { volts: { x: 4, y: 0 } }, right: { volts: { x: -2, y: 1 } } } as never);
    const shot = h.snapshot!(true, false)!;
    expect(shot).toMatchObject({ reset: true, indexed: false, stackCount: 3 });
    expect([shot.meta.left.volt, shot.meta.right.volt]).toEqual([{ x: 4, y: 0 }, { x: -2, y: 1 }]);
    await open.pop()!();

    setup();
    await ready();
    expect(h.snapshot!(true, false)).toBeNull();
  });

  it("a capture while the app opens is refused as not ready", async () => {
    const { call } = setup(lens);
    await expect(call("captureShot", {})).rejects.toMatchObject({ code: "not_ready", message: "Capture not ready" });
    await ready();
  });

  it("a reloaded window goes on from the last aim, a pinned eye on its pin, until the next steer", async () => {
    const { session, server, call, telemetry } = setup(lens);
    await ready();
    await call("steer", { mode: "angle", value: { x: 0.2, y: 0.1 } });
    await call("splitEye", { side: "l", volt: { x: 4, y: 0 } });
    await leave(session, server);
    motion().follow.mockClear();
    await expect(call("steer", { mode: "angle", value: { x: 0.3, y: 0 } })).rejects.toThrow("manual-control is not open");
    session.subscribe(server);
    session.open();
    await ready();
    expect(motion().follow.mock.calls.slice(-2)).toEqual([
      ["L", { volts: { x: 4, y: 0 } }], ["R", { angles: { x: -0.2, y: 0.1 } }]]);
    expect(telemetry).toMatchObject({ ready: true, target: { x: 2, y: 1 }, target_angle: { x: 0.2, y: 0.1 }, split: { l: true, r: false } });
    await call("steer", { mode: "angle", value: { x: 0.2, y: 0.1 } });
    expect(motion().follow).toHaveBeenLastCalledWith("both", { angles: [{ x: 0.2, y: 0.1 }, { x: -0.2, y: 0.1 }] });
    await flush();
    expect(telemetry.split).toEqual({ l: false, r: false });
  });

  it("a slider moves the mirrors at once, also after the output was off", async () => {
    const { call, set } = setup(lens);
    await ready();
    await call("steer", { mode: "angle", value: { x: 0.2, y: 0 } });
    motion().follow.mockClear();
    set("verge", 0.5);
    await flush();
    expect(motion().follow).toHaveBeenCalledWith("both", expect.anything());
    await node.operator(false);
    await node.operator(true);
    motion().follow.mockClear();
    set("shift", 1);
    await flush();
    expect(motion().follow).toHaveBeenLastCalledWith("both", expect.anything());
  });

  it("finishes its files before the trigger and the mirrors go", async () => {
    const { session, server } = setup();
    await ready();
    motion().halt.mockImplementation(() => void h.ends.push("mirrors"));
    await leave(session, server);
    expect(h.ends.slice(0, 4)).toEqual(["capture", "recording", "trigger", "mirrors"]);
  });
});

describe("manual-control graph", () => {
  const inputs = (id: string) => graphReport().find((row) => row.id === id)?.inputs.map(({ from }) => from);

  it("matches the warped foveas, and opens on the frame's middle", async () => {
    const { telemetry } = setup({ calibration: { sensor_size: { width: 16, height: 16 } }, position: () => [{ x: 8, y: 8 }], angular: () => [{ x: 0, y: 0 }] });
    await ready();
    expect(inputs("stereo/manual")).toEqual(["camera/L/undistort", "camera/R/undistort"]);
    expect(telemetry).toMatchObject({ size: { width: 16, height: 16 }, target: { x: 8, y: 8 } });
  });

  it("matches the plain pictures without a center calibration", async () => {
    setup();
    await ready();
    expect(inputs("stereo/manual")).toEqual(["camera/L/convert", "camera/R/convert"]);
  });

  it("runs nothing until a window reads it", async () => {
    setup();
    await ready();
    expect(declared().flatMap(({ pipe }) => pipe?.readers ?? [])).toEqual([]);
  });
});
