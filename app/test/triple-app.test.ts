// Teardown order and cancellation of a triple app, exercised through
// calibrate-drift, the first app built on orchestrator/triple-app.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const ctl = vi.hoisted(() => ({
  log: [] as string[],
  acquire: null as null | (() => Promise<unknown>),
  read: null as null | (() => Promise<unknown>),
  capturing: false,
  recordingActive: false,
}));
const log = (event: string) => ctl.log.push(event);

vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: () => ctl.acquire!(),
}));
vi.mock("@orchestrator/graph-topology", () => ({
  registerGraphWiring: () => () => log("graph wiring removed"),
}));
vi.mock("@orchestrator/store-hub", () => ({
  read: () => ctl.read!(),
  update: async () => {},
}));
vi.mock("@orchestrator/controller", () => ({ activeController: () => null }));
vi.mock("@orchestrator/motion-session", async (importOriginal) => {
  const { motionNode } = await import("@orchestrator/motion-node");
  return {
    ...(await importOriginal<typeof import("@orchestrator/motion-session")>()),
    useMotionLease: (scope: { defer(f: () => unknown): void }, o: { owner: string; aim(): void }) => {
      const lease = motionNode().acquire(o.owner);
      scope.defer(() => lease.release());
      queueMicrotask(o.aim);
      return { lease, calibrated: true, steerable: () => true };
    },
  };
});
vi.mock("@orchestrator/marker-tracker", () => ({
  startServo: () => ({ override: { left: null, right: null }, stop: () => log("servo stopped") }),
}));
vi.mock("@orchestrator/marker-calibration", () => ({
  createTrackerTriple: () => ({ L: {}, C: {}, R: {} }),
  bindDetections: () => {},
  detectionViews: () => ({}),
  retarget: () => {},
  stopTriple: () => (log("trackers stopped"), null),
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({
    get active() {
      return ctl.recordingActive;
    },
    start: async () => true,
    stop: async () => log("recording stopped"),
  }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({
    get capturing() {
      return ctl.capturing;
    },
    activeCapture: Promise.resolve().then(() => log("capture settled")),
    build: () => log("capture built"),
    stop: async () => log("capture stopped"),
  }),
  rawTripleShot: () => null,
}));

import calibrateDriftSession from "@modules/calibrate-drift/session";

function triple() {
  const lease = (role: string) => ({
    camera: { serial: role, getFeatureInt: () => 100 },
    release: () => log(`lease ${role} released`),
  });
  return {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    inputs: { LE: {}, RE: {}, CI: {}, config: {} },
    configPath: ["triples", "abc"],
    undistort: { angular: (p: unknown[]) => p },
  };
}

function open() {
  const broker = {
    connect: () => ({ shmName: "/c", spec: { channels: 4, bytesPerFrame: 1 } }),
    disconnect: () => log("center disconnected"),
  };
  const session = calibrateDriftSession(broker as never, {} as never);
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  const client = new Channel(b);
  const tele: Record<string, unknown> = {};
  const errors: unknown[] = [];
  client.on(topic.telemetry("calibrate-drift"), (p: Record<string, unknown>) => Object.assign(tele, p));
  client.on(topic.status("calibrate-drift"), (p: { error?: unknown }) => p?.error && errors.push(p.error));
  session.attach(server);
  session.subscribe(server);
  const call = (cmd: string, arg?: unknown) => client.request(topic.command("calibrate-drift", cmd), arg);
  const close = async () => {
    session.unsubscribe(server);
    await session.drained();
  };
  return { tele, errors, call, close };
}

async function settle() {
  for (let i = 0; i < 10; i++) await flush();
}

beforeEach(() => {
  ctl.log.length = 0;
  ctl.acquire = async () => triple();
  ctl.read = async () => ({});
  ctl.capturing = false;
  ctl.recordingActive = false;
});

describe("triple app teardown", () => {
  it("drains capture before its centre pipe, and capture, recording and loops before the leases", async () => {
    const h = open();
    await settle();
    expect(h.tele.ready).toBe(true);
    await h.close();
    const at = (event: string) => {
      const i = ctl.log.indexOf(event);
      expect(i, event).toBeGreaterThanOrEqual(0);
      return i;
    };
    const firstLease = Math.min(at("lease L released"), at("lease C released"), at("lease R released"));
    expect(at("capture settled")).toBeLessThan(at("capture stopped"));
    expect(at("capture stopped")).toBeLessThan(at("center disconnected"));
    for (const event of ["capture stopped", "center disconnected", "recording stopped", "servo stopped", "trackers stopped"]) {
      expect(at(event), event).toBeLessThan(firstLease);
    }
  });

  it("a window closed while leasing releases the triple and builds nothing", async () => {
    let grant!: (t: unknown) => void;
    ctl.acquire = () => new Promise((resolve) => (grant = resolve));
    const h = open();
    await settle();
    const closed = h.close();
    grant(triple());
    await closed;
    await settle();
    expect(ctl.log).toContain("lease C released");
    expect(ctl.log).not.toContain("capture built");
    expect(h.tele.ready).not.toBe(true);
    expect(h.errors).toEqual([]);
  });

  it("a window closed while loading the config unwinds without reporting a failure", async () => {
    let load!: (doc: unknown) => void;
    ctl.read = () => new Promise((resolve) => (load = resolve));
    const h = open();
    await settle();
    const closed = h.close();
    load({});
    await closed;
    await settle();
    expect(ctl.log).toContain("lease R released");
    expect(ctl.log).not.toContain("servo stopped");
    expect(h.tele.ready).not.toBe(true);
    expect(h.errors).toEqual([]);
  });

  it("capture and recording exclude each other and hold the drain", async () => {
    const h = open();
    await settle();
    ctl.capturing = true;
    expect(await h.call("startRecording", { path: "/tmp/x" })).toBe(false);
    ctl.capturing = false;
    expect(await h.call("startRecording", { path: "/tmp/x" })).toBe(true);
    await h.close();
  });
});
