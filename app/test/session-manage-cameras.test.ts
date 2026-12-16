// Manage-cameras teardown: a refresh still opening cameras when the window
// closes releases them and starts no poll; closing during a trigger test lets
// the test restore free-run on a live lease before the cameras are released,
// and the session reports busy while the test runs.

import { afterEach, describe, expect, it, vi } from "vitest";
import { Channel } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const ctl = vi.hoisted(() => ({
  events: [] as string[],
  roles: {} as Record<string, string>,
  acquireMany: null as null | ((serials: string[]) => Promise<Map<string, unknown>>),
  softwareGate: null as null | Promise<void>,
}));

const lease = (serial: string) => ({
  camera: { serial, exposure: 0, frame_rate_range: { min: 0, max: 30 }, softwareTrigger: () => {} },
  release: () => ctl.events.push(`release:${serial}`),
});

vi.mock("@orchestrator/camera", () => ({
  cameraConfigPath: (c: { serial: string }) => ["cameras", c.serial],
  cameraInfo: (c: { serial: string }) => ({ serial: c.serial }),
  listCameraInfo: async () => Object.keys(ctl.roles).map((serial) => ({ serial })),
}));
vi.mock("@orchestrator/registry", () => ({
  acquire: async (serial: string) => lease(serial),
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
vi.mock("@orchestrator/controller", () => ({ activeController: () => null }));
vi.mock("@orchestrator/native-probes", () => ({ nativeProbes: () => ({}) }));

import manageCamerasSession from "@modules/manage-cameras/session";

async function settle(n = 12) {
  for (let i = 0; i < n; i++) await flush();
}

function setup(roles: Record<string, string>) {
  ctl.events.length = 0;
  ctl.roles = roles;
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

afterEach(() => vi.useRealTimers());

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
