// Manage-cameras teardown: a refresh still opening cameras when the window
// closes releases them and starts no poll; closing during a trigger test lets
// the test restore free-run on a live lease before the cameras are released,
// and the session reports busy while the test runs. With a controller, the
// hardware legs expose each camera once while both mirrors hold.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Channel } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const ctl = vi.hoisted(() => ({
  events: [] as string[],
  roles: {} as Record<string, string>,
  acquireMany: null as null | ((serials: string[]) => Promise<Map<string, unknown>>),
  softwareGate: null as null | Promise<void>,
  frames: null as null | Record<string, number>,
  refusals: {} as Record<string, string>,
}));

const lease = (serial: string) => ({
  camera: {
    serial,
    exposure: 0,
    getFeatureInt: () => 16,
    frame_rate_range: { min: 0, max: 30 },
    softwareTrigger: () => {
      if (ctl.frames) ctl.frames[serial] = (ctl.frames[serial] ?? 0) + 1;
    },
  },
  release: () => ctl.events.push(`release:${serial}`),
});

vi.mock("@orchestrator/camera", () => ({
  cameraConfigPath: (c: { serial: string }) => ["cameras", c.serial],
  cameraInfo: (c: { serial: string }) => ({ serial: c.serial }),
  listCameraInfo: async () => Object.keys(ctl.roles).map((serial) => ({ serial })),
  unidentifiedCameras: () => [],
}));
vi.mock("@orchestrator/registry", () => ({
  acquire: async (serial: string) => lease(serial),
  openRefusal: (serial: string) => ctl.refusals[serial],
  acquireMany: (serials: string[]) => ctl.acquireMany!(serials),
  retryUntil: async (fn: () => Promise<unknown>, o?: { signal?: AbortSignal }) =>
    o?.signal?.aborted ? null : fn(),
}));
vi.mock("@orchestrator/store-hub", () => ({
  read: async (path: string[]) => ({ role: ctl.roles[path[1]!] }),
  update: async () => {},
  write: async () => {},
}));
vi.mock("@orchestrator/camera-trigger", () => ({
  enableSoftwareTrigger: async () => {
    await ctl.softwareGate;
  },
  enableHardwareTrigger: async () => {},
  disableHardwareTrigger: async (l: { camera: { serial: string } }) =>
    void ctl.events.push(`free-run:${l.camera.serial}`),
}));
import type { Motion } from "core/Motion";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { graphReport, setGraph, type Row } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import { MotionNode, setMotionNodeForTest } from "@orchestrator/motion-node";
import manageCamerasSession from "@modules/manage-cameras/session";
import { makeFakeDevice, makeFakeMotion, type FakeMotion } from "./helpers/fake-device";

async function settle(n = 12) {
  for (let i = 0; i < n; i++) await flush();
}

function setup(roles: Record<string, string>) {
  ctl.events.length = 0;
  ctl.roles = roles;
  ctl.refusals = {};
  ctl.softwareGate = null;
  ctl.acquireMany = async (serials) => new Map(serials.map((s) => [s, lease(s)]));
  const session = manageCamerasSession();
  const ch = new Channel(createEndpointPair()[0]);
  session.subscribe(ch);
  return {
    session,
    close: () => {
      session.unsubscribe(ch);
      return session.drained();
    },
    call: (name: string) => session.invokeCommand(name, undefined) as Promise<unknown>,
  };
}

/** The in-memory graph, with each converter's output count read from `ctl.frames`. */
function countingGraph() {
  const graph = memoryGraph();
  const count = ({ id }: Row) => ctl.frames?.[id.split("/")[1]!] ?? 0;
  return {
    ...graph,
    report: () => graph.report().map((row): Row =>
      row.kind === "convert" ? { ...row, stats: { outputs: { frame: { count: count(row) } } } as unknown as Row["stats"] } : row),
  };
}

beforeEach(() => setGraph(countingGraph()));
afterEach(() => {
  vi.useRealTimers();
  expect(graphReport().filter(({ epoch }) => epoch)).toEqual([]);
  ctl.frames = null;
  setMotionNodeForTest(null);
});

describe("a camera that refuses free run", () => {
  it("is named and left out; the others are listed", async () => {
    const h = setup({ A: "L", B: "R", C: "C" });
    ctl.refusals = { B: "Camera B does not run free: TriggerMode is not Off" };
    ctl.acquireMany = async (serials) => new Map(serials.filter((s) => s !== "B").map((s) => [s, lease(s)]));
    await expect(h.call("refresh")).resolves.toEqual([{ serial: "A" }, { serial: "C" }]);
    expect(h.session.agentSnapshot().status.error).toBe(ctl.refusals.B);
    await h.close();
  });
});

describe("manage-cameras teardown", () => {
  it("a refresh that outlives the window releases what it opened and starts no poll", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = setup({ A: "L", B: "R" });
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    ctl.acquireMany = async (serials) => {
      await gate;
      return new Map(serials.map((s) => [s, lease(s)]));
    };
    const refreshing = h.call("refresh");
    await settle();
    await h.close();
    open();
    await expect(refreshing).resolves.toEqual([]);
    await settle();
    expect(ctl.events.sort()).toEqual(["release:A", "release:B"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closing mid trigger test restores free-run before releasing, and reports busy", async () => {
    const h = setup({ A: "L", B: "R" });
    await h.call("refresh");
    let open!: () => void;
    ctl.softwareGate = new Promise<void>((r) => (open = r));
    const testing = h.call("testTrigger");
    await settle();
    expect(h.session.busyReason()).toBe("trigger test in progress");

    const drained = h.close();
    await settle();
    expect(ctl.events.filter((e) => e.startsWith("release"))).toEqual([]);
    open();
    await testing;
    await drained;
    const firstRelease = ctl.events.findIndex((e) => e.startsWith("release"));
    expect(ctl.events.slice(0, firstRelease)).toEqual(
      expect.arrayContaining(["free-run:A", "free-run:B"]),
    );
    expect(ctl.events.filter((e) => e.startsWith("release")).sort()).toEqual([
      "release:A",
      "release:B",
    ]);
    expect(h.session.busyReason()).toBeNull();
  });

  it("a window reopened during the trigger test refreshes onto fresh leases", async () => {
    const h = setup({ A: "L", B: "R" });
    await h.call("refresh");
    let open!: () => void;
    ctl.softwareGate = new Promise<void>((r) => (open = r));
    const testing = h.call("testTrigger");
    await settle();
    void h.close();
    h.session.subscribe(new Channel(createEndpointPair()[0]));
    const refreshing = h.call("refresh");
    await settle();
    open();
    await testing;
    await expect(refreshing).resolves.toHaveLength(2);
    expect(ctl.events.filter((e) => e.startsWith("release")).sort()).toEqual([
      "release:A",
      "release:B",
    ]);
    ctl.events.length = 0;
    h.session.dispose();
    await h.session.drained();
    expect(ctl.events.filter((e) => e.startsWith("release")).sort()).toEqual([
      "release:A",
      "release:B",
    ]);
  });
});

describe("manage-cameras graph", () => {
  it("declares each leased camera with its role, and holds the converters only while testing", async () => {
    const h = setup({ A: "L", B: "R" });
    await h.call("refresh");
    const rows = () => graphReport().filter(({ epoch }) => epoch).map(({ id, label, state }) => [id, label, state]);
    expect(rows()).toEqual([
      ["camera/A", "L", "parked"], ["camera/A/convert", undefined, "parked"],
      ["camera/B", "R", "parked"], ["camera/B/convert", undefined, "parked"],
    ]);
    let open!: () => void;
    ctl.softwareGate = new Promise<void>((resolve) => (open = resolve));
    const testing = h.call("testTrigger");
    await settle();
    expect(rows().filter(([, , state]) => state === "running").map(([id]) => id)).toEqual(["camera/A/convert", "camera/B/convert"]);
    open();
    await testing;
    expect(rows().some(([, , state]) => state === "running")).toBe(false);
    await h.close();
  });
});

describe("manage-cameras trigger test", () => {
  it("exposes each fovea camera once while both mirrors hold, then releases them", async () => {
    expect(nodeId.convert("A")).toBe("camera/A/convert");
    let motion!: FakeMotion;
    const node = new MotionNode({
      open: () => {
        motion = makeFakeMotion();
        return motion as unknown as Motion;
      },
    });
    setMotionNodeForTest(node);
    node.bindController(makeFakeDevice() as never);
    const serialOf: Record<string, string> = { L: "A", R: "B" };
    let converting: string[] = [];
    motion.expose.mockImplementation((request: { cameras: string[] }) => {
      converting = graphReport().filter(({ kind, state }) => kind === "convert" && state === "running").map(({ id }) => id);
      for (const camera of request.cameras) ctl.frames![serialOf[camera]!]! += 1;
      return 1;
    });
    motion.setPose({
      controllerUs: 0,
      left: { d: { x: 0, y: 0 }, volts: { x: 3, y: 4 }, rate: { x: 0, y: 0 }, held: true, mirror: null },
      right: null,
    });
    const h = setup({ A: "L", B: "R", D: "" });
    ctl.frames = { A: 0, B: 0 };
    await h.call("refresh");
    await h.call("testTrigger");
    expect(converting).toEqual([nodeId.convert("A"), nodeId.convert("B")]);

    expect(motion.follow).toHaveBeenCalledWith("both", { volts: [{ x: 3, y: 4 }, { x: 0, y: 0 }] });
    expect(motion.expose.mock.calls.map(([request]) => request)).toEqual([
      { cameras: ["L"], pulseUs: 5000 },
      { cameras: ["R"], pulseUs: 5000 },
    ]);
    expect(node.owners()).toEqual({ L: null, R: null });
    await h.close();
  });
});
