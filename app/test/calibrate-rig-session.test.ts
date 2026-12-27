// The calibrate-rig session around a run: what it lists, when it refuses, that it
// steers in volts, sets and restores the cameras, and leaves its evidence on disk.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Motion } from "core/Motion";
import { Channel, topic } from "@lib/orchestrator/protocol";
import type { RigTerms } from "@modules/calibrate-rig/rig-solver-work";
import type { RigRun, Role } from "@modules/calibrate-rig/contract";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import { setActiveController } from "@orchestrator/controller";
import { recordedCameraSettings } from "@orchestrator/camera-settings";
import { captureHarness, facing } from "./helpers/capture-harness";
import { makeFakeDevice, makeFakeMotion, type FakeMotion } from "./helpers/fake-device";
import { reckon } from "./helpers/simulated-rig";
import { createEndpointPair, flush } from "./fake-endpoint";

type P = { x: number; y: number };
const ctl = vi.hoisted(() => ({ triple: null as unknown, folder: "", sim: null as unknown as ReturnType<typeof import("./helpers/capture-harness").captureHarness>["sim"], store: new Map<string, unknown>(), write: async () => {} }));

vi.mock("@orchestrator/calibration", async (orig) => ({
  ...(await orig<object>()),
  acquireTriple: async () => ctl.triple,
  loadMotionCalibration: async () => ({ calibration: { id: "steering" }, dispose: () => {} }),
}));
vi.mock("@orchestrator/session-resources", async (orig) => ({ ...(await orig<object>()), publishSerials: () => {} }));
vi.mock("@orchestrator/save-directory", () => ({ newSaveFolder: async () => ctl.folder }));
vi.mock("@modules/calibrate-rig/rig-solver", async () => {
  const { createSolverWork } = await import("@modules/calibrate-rig/rig-solver-work");
  return { createRigSolver: (terms: RigTerms) => { const work = createSolverWork(terms); return { add: async (pose: never) => work.add(pose), solve: async () => work.solve(), close() {} }; } };
});
vi.mock("@orchestrator/store-hub", () => ({
  read: async (path: string | string[], fallback: unknown) => ctl.store.get([path].flat().join("/")) ?? fallback,
  write: async (path: string | string[], value: unknown) => void ctl.store.set([path].flat().join("/"), value),
  list: async () => [],
  subscribe: () => () => {},
  subscribeDirectory: () => () => {},
}));
// What the comparison and the write do has its own test; here only when they may run.
vi.mock("@modules/calibrate-rig/apply", async (orig) => ({
  ...(await orig<object>()),
  applicationOf: async (...args: never[]) => {
    const real = await (await orig<typeof import("@modules/calibrate-rig/apply")>()).applicationOf(...args as unknown as Parameters<typeof import("@modules/calibrate-rig/apply").applicationOf>);
    return { get view() { return real.view; }, write: () => ctl.write() };
  },
}));
vi.mock("@orchestrator/until", () => ({ until: async (check: () => boolean) => void check() }));
vi.mock("@modules/calibrate-rig/detector-feed", () => ({
  createDetectorFeed: (serial: string) => ({
    restart: () => {},
    next: (_after: bigint, _us: number, signal: AbortSignal) => ctl.sim.rig.next(serial as Role, 0n, signal),
    close: async () => {},
  }),
}));

import { setGraph } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import { createTeardown, DRAIN_MS } from "@orchestrator/teardown";
import type { InstanceToMain } from "@lib/orchestrator/instance-messages";
import calibrateRigSession from "@modules/calibrate-rig/session";

let motion: FakeMotion, node: MotionNode;
beforeEach(() => {
  const memory = memoryGraph();
  setGraph({
    ...memory,
    apply(owner, description) {
      const detector = description.nodes?.["camera/C/target"];
      if (detector?.kind === "target") ctl.sim.rig.setLayout(detector.params.layout as never);
      return memory.apply(owner, description);
    },
  });
  ctl.folder = mkdtempSync(join(tmpdir(), "calibrate-rig-"));
  node = new MotionNode({ open: () => (motion = makeFakeMotion()) as unknown as Motion });
  setMotionNodeForTest(node);
  const device = makeFakeDevice();
  node.bindController(device as never);
  setActiveController(device as never);
});
afterEach(() => {
  setActiveController(null);
  setMotionNodeForTest(null);
  rmSync(ctl.folder, { recursive: true });
});

function camera(serial: Role) {
  const state = { exposure: 8_000, exposure_auto: "Continuous", frame_rate: 40, frame_rate_enable: true, gain: 5, gain_auto: "Continuous", trigger_source: "Line0", pixel_format: "BayerRG12p" };
  return Object.assign(state, {
    serial, vendor: "v", model: "m", gain_available: true, gain_auto_available: true, exposure_range: { min: 10, max: 200_000 }, frame_rate_range: { min: 1, max: 60 }, gain_range: { min: 0, max: 48 },
    getFeature: (name: string) => (name === "TriggerMode" ? "Off" : ""), setFeature() {}, getExposureMode: () => "Timed", setExposureMode: () => true,
    getFeatureInt: (name: string) => (name === "Width" ? 1440 : 1080),
  });
}

async function open({ found = true, connected = true } = {}) {
  const { sim } = captureHarness({ painter: reckon, placements: [facing(1500)] }), { steering, direction, baselineMm } = sim.rig;
  ctl.sim = sim;
  const cameras = { C: camera("C"), L: camera("L"), R: camera("R") };
  const lease = (role: Role) => ({ camera: cameras[role], reconfigure: async (change: () => void) => change(), release: () => {} });
  ctl.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") }, configPath: ["triples", "abc"], baselineMm,
    inputs: { config: {} }, magnification: { L: null, R: null },
    conv: { A2V: { L: steering.L.toVolts, R: steering.R.toVolts }, V2A: { L: steering.L.toAngle, R: steering.R.toAngle } },
    undistort: { calibration: undefined, angular: (pts: P[]) => pts.map(p => { const t = direction(p); return { x: Math.atan(t.x), y: Math.atan(t.y) }; }) },
  };
  if (!found) ctl.triple = null;
  if (!connected) await node.unbindController();
  const session = calibrateRigSession(), [a, b] = createEndpointPair(), server = new Channel(a), client = new Channel(b);
  const listeners: (() => void)[] = [], { connectors } = sim.fake;
  let there = true;
  session.connectors = { ...connectors, peers: () => (there ? connectors.peers() : []), onPeers: listener => { listeners.push(() => listener([])); return () => {}; } };
  session.attach(server);
  session.subscribe(server);
  const tele: Record<string, unknown> = {};
  let told = () => {};
  client.on(topic.telemetry("calibrate-rig"), (p: Record<string, unknown>) => { Object.assign(tele, p); told(); });
  for (let i = 0; i < 10; i++) await flush();
  motion.probe.mockReturnValue({ lanes: [{ limits: { rangeVolts: 155 } }, { limits: { rangeVolts: 155 } }] });
  const sent: P[][] = [];
  motion.follow.mockImplementation(((_eye: string, { volts: [L, R] }: { volts: [P, P] }) => {
    sent.push([L, R]);
    void sim.rig.point({ L, R }, new AbortController().signal);
    const side = (volts: P) => { const own = { d: { x: 0, y: 0 }, volts, angles: null, rate: { x: 0, y: 0 } }; return { ...own, held: true, mirror: own }; };
    motion.setPose({ controllerUs: 0, left: side(L), right: side(R) } as never);
  }) as never);
  const listed = () => Object.fromEntries((session as unknown as { commandList(): { name: string; unavailable: string | null; moves?: boolean }[] }).commandList().map(c => [c.name, c]));
  return {
    session, cameras, sent, tele, listed, call: (cmd: string, arg?: unknown) => client.request(topic.command("calibrate-rig", cmd), arg),
    async leave() { session.unsubscribe(server); await session.drained(); await flush(); },
    async visit() { session.subscribe(server); for (let i = 0; i < 10; i++) await flush(); },
    display(on: boolean) { there = on; listeners.forEach(tell => tell()); }, run: () => tele.run as RigRun,
    /** Resolves as the run comes to that visit. */
    visiting: (index: number) => new Promise<void>(resolve => { told = () => { if ((tele.run as RigRun | undefined)?.visit.index === index) resolve(); }; }),
  };
}

describe("the calibrate-rig session", () => {
  it("runs, steers in volts, gives the cameras back and keeps the evidence", async () => {
    const h = await open();
    await vi.waitFor(() => expect(h.tele).toMatchObject({ ready: true, blocked: null }));
    expect(h.listed()).toMatchObject({ start: { unavailable: null, moves: true }, stop: { unavailable: null }, nextPlacement: { unavailable: expect.any(String), moves: true }, status: { unavailable: null } });
    const result = await h.call("start", { placements: 1 });
    expect(result).toMatchObject({ poses: 1, visits: 10, ended: null, faults: expect.arrayContaining(["no_platform", "single_depth"]), holdout: { poses: 0, visits: 2 } });
    expect(h.sent.length).toBeGreaterThanOrEqual(6);
    expect(h.cameras.L).toMatchObject({ exposure: 8_000, exposure_auto: "Continuous", frame_rate: 40, gain: 5, gain_auto: "Continuous" });
    expect(recordedCameraSettings("L")).toBeUndefined();
    // One facing display does not tell the lens from the distance.
    await vi.waitFor(() => expect(h.tele.apply).toMatchObject({ saved: false, held: expect.arrayContaining(["wide.f"]) }));
    expect((h.tele.seen as { C: number[] }).C.length).toBe(2 * (h.tele.run as RigRun).dots.C!);
    for (const own of ["apply", "revert", "resend"]) expect(h.listed()).not.toHaveProperty(own);
    const { evidence } = await h.call("status") as RigRun;
    const lines = gunzipSync(readFileSync(evidence!.path)).toString().trim().split("\n").map(line => JSON.parse(line));
    expect(evidence!.bytes).toBe(readFileSync(evidence!.path).length);
    expect([lines[0].kind, lines.at(-1).kind, lines.filter(l => l.kind === "picture").length]).toEqual(["run", "result", 1 + 10 + 3 + 1]);
  });

  it("waits for Continue when the output went off, though it is on again", async () => {
    const h = await open();
    await vi.waitFor(() => expect(h.tele).toMatchObject({ ready: true, blocked: null }));
    const second = h.visiting(2), run = h.call("start", { placements: 1 });
    await second;
    await node.operator(false);
    await vi.waitFor(() => expect(h.run()).toMatchObject({ phase: "waiting", next: "resume_output" }));
    await vi.waitFor(() => expect(h.listed().nextPlacement!.unavailable).toBe("The mirror output is switched off."));
    await expect(h.call("nextPlacement")).rejects.toThrow("switched off");
    const [sent, before] = [h.sent.length, h.run()];
    await node.operator(true);
    await vi.waitFor(() => expect(h.listed().nextPlacement!.unavailable).toBeNull());
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(h.sent.length).toBe(sent);
    expect(h.run()).toMatchObject({ phase: "waiting", pose: before.pose, visit: before.visit });
    await h.call("nextPlacement");
    expect(await run).toMatchObject({ poses: 1, visits: 10, skipped: {}, ended: null });
  });

  it("waits for Continue when the controller was lost and is back", async () => {
    const h = await open();
    await vi.waitFor(() => expect(h.tele).toMatchObject({ ready: true, blocked: null }));
    const second = h.visiting(2), run = h.call("start", { placements: 1 });
    await second;
    const lost = motion;
    await node.unbindController();
    setActiveController(null);
    await vi.waitFor(() => expect(h.run()).toMatchObject({ phase: "waiting", next: "resume_output" }));
    await vi.waitFor(() => expect(h.listed().nextPlacement!.unavailable).toBe("The controller disconnected."));
    await expect(h.call("nextPlacement")).rejects.toThrow("disconnected");
    const [sent, before] = [h.sent.length, h.run()];
    const device = makeFakeDevice();
    node.bindController(device as never);
    setActiveController(device as never);
    for (const name of ["probe", "follow"] as const) motion[name].mockImplementation(lost[name].getMockImplementation() as never);
    await vi.waitFor(() => expect(h.tele.motion_status).toMatchObject({ kind: "waiting", title: "Waiting since the controller disconnected" }));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(h.sent.length).toBe(sent);
    expect(h.run()).toMatchObject({ phase: "waiting", pose: before.pose, visit: before.visit });
    await h.call("nextPlacement");
    expect(await run).toMatchObject({ poses: 1, visits: 10, skipped: {}, ended: null });
  });

  it("never writes a calibration beside a run, nor runs beside a write", async () => {
    const h = await open();
    await vi.waitFor(() => expect(h.tele).toMatchObject({ ready: true, blocked: null }));
    const run = h.call("start", { placements: 1 });
    await vi.waitFor(() => expect(h.run().phase).not.toBe("idle"));
    await expect(h.call("apply")).rejects.toThrow("in progress");
    await expect(h.call("revert")).rejects.toThrow("in progress");
    await expect(h.call("resend")).rejects.toThrow("in progress");
    await run;
    await vi.waitFor(() => expect(h.tele.apply).not.toBeNull());

    let written!: () => void;
    ctl.write = () => new Promise<void>(resolve => { written = resolve; });
    const write = h.call("apply");
    await vi.waitFor(() => expect(h.tele.blocked).toMatchObject({ code: "busy" }));
    await expect(h.call("start", { placements: 1 })).rejects.toThrow("in progress");
    await expect(h.call("apply")).rejects.toThrow("in progress");
    written();
    await write;
    await vi.waitFor(() => expect(h.tele.blocked).toBeNull());
    await expect(h.call("revert")).rejects.toThrow("no earlier calibration");
  });

  it("closing the app waits for a calibration write, and so does the next visit", async () => {
    const h = await open();
    await vi.waitFor(() => expect(h.tele).toMatchObject({ ready: true, blocked: null }));
    await h.call("start", { placements: 1 });
    await vi.waitFor(() => expect(h.tele.apply).not.toBeNull());
    let written!: () => void;
    ctl.write = () => new Promise<void>(resolve => { written = resolve; });
    const write = h.call("apply");
    await vi.waitFor(() => expect(h.tele.blocked).toMatchObject({ code: "busy" }));
    let closed = false;
    const left = h.leave().then(() => { closed = true; }), next = h.visit();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(closed).toBe(false);
    await expect(h.call("start", { placements: 1 })).rejects.toMatchObject({ code: "not_ready" });
    written();
    await Promise.all([write, left, next]);
    await vi.waitFor(() => expect(h.tele).toMatchObject({ ready: true, blocked: null, apply: null }));
  });

  it("a process that ends gives a calibration write the time a recording has", async () => {
    const h = await open();
    await vi.waitFor(() => expect(h.tele).toMatchObject({ ready: true, blocked: null }));
    await h.call("start", { placements: 1 });
    await vi.waitFor(() => expect(h.tele.apply).not.toBeNull());
    let written!: () => void;
    ctl.write = () => new Promise<void>(resolve => { written = resolve; });
    const write = h.call("apply");
    await vi.waitFor(() => expect(h.tele.blocked).toMatchObject({ code: "busy" }));
    const left = h.leave(); // its window goes first
    const steps: InstanceToMain[] = [];
    const ended = createTeardown({
      disarm: async () => true, sessions: () => [h.session], afterDrain() {}, stopOpening() {}, camerasGranted: () => false,
      closeCameras: async () => {}, post: message => steps.push(message), die() {}, log: { log() {}, error() {} },
    }).run("requested");
    await new Promise(resolve => setTimeout(resolve, DRAIN_MS + 200));
    written();
    await Promise.all([write, left, ended]);
    expect(steps).toContainEqual({ type: "teardown", event: expect.objectContaining({ at: "done", step: "sessions", outcome: "drained" }) });
    expect(steps.at(-1)).toEqual({ type: "quiesced" });
  });

  it("a run that closing the app ended leaves nothing for the next visit", async () => {
    const h = await open();
    await vi.waitFor(() => expect(h.tele).toMatchObject({ ready: true, blocked: null }));
    const second = h.visiting(2), run = h.call("start", { placements: 1 }).catch(() => {});
    await second;
    await h.leave();
    await run;
    await expect(h.call("status")).rejects.toMatchObject({ code: "not_ready" });
    await h.visit();
    expect(await h.call("status")).toMatchObject({ phase: "idle", visit: { index: 0 }, result: null });
    expect(h.tele).toMatchObject({ run: { phase: "idle" }, apply: null });
  });

  it("names the part of the rig that is missing", async () => {
    const bare = await open({ found: false });
    await vi.waitFor(() => expect(bare.tele).toMatchObject({ blocked: { code: "no_cameras" } }));
    expect(bare.listed().start!.unavailable).not.toBeNull();
    await expect(bare.call("start", {})).rejects.toThrow("not all connected");
    expect(await bare.call("status")).toMatchObject({ phase: "idle" });
    await bare.call("stop");
    const still = await open({ connected: false });
    await vi.waitFor(() => expect(still.tele).toMatchObject({ blocked: { code: "no_controller" } }));
  });

  it("refuses to start without a display, and says so in its list", async () => {
    const h = await open();
    await vi.waitFor(() => expect(h.tele).toMatchObject({ ready: true, blocked: null }));
    h.display(false);
    await vi.waitFor(() => expect(h.tele.blocked).toMatchObject({ code: "no_display" }));
    expect(h.listed().start!.unavailable).toBe("No TeleCanvas display is connected.");
    await expect(h.call("start", {})).rejects.toThrow("No TeleCanvas display");
    await expect(h.call("nextPlacement")).rejects.toThrow("does not wait");
    expect(h.sent).toEqual([]);
  });
});
