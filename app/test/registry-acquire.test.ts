// Registry discovery: concurrent acquisitions share one open, partial
// failures unwind, releaseAll covers opens in flight, retries are abortable.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type FakeCamera = { serial: string; getFeature: (name: string) => string; getFeatureInt: () => number; release: ReturnType<typeof vi.fn> };

const ctl = vi.hoisted(() => ({
  list: undefined as unknown as () => Promise<FakeCamera[]>,
  bus: [] as FakeCamera[],
  opens: [] as string[],
  applyStoredConfig: undefined as unknown as (c: FakeCamera) => Promise<void>,
}));

vi.mock("@orchestrator/camera", () => ({
  applyStoredConfig: (c: FakeCamera) => ctl.applyStoredConfig(c),
  cameraConfigPath: () => [],
  notOpened: (serial: string, error: Error) => `Camera ${serial} did not open: ${error.message}`,
  unidentifiedCameras: () => [],
  cancelOpens: () => {},
  openWithin: async (id: string) => (ctl.opens.push(id), ctl.bus.find((c) => c.serial === id)),
  connectedCameras: async () => new Map((ctl.bus = await ctl.list()).map((c) => [c.serial, { serial: c.serial }])),
}));
vi.mock("@orchestrator/store-hub", () => ({ read: async (_p: unknown, d: unknown) => d }));

const camera = (serial: string): FakeCamera => ({ serial, getFeature: (name) => { throw new Error(`[${name}] Not found`); }, getFeatureInt: () => 16, release: vi.fn() });

beforeEach(() => {
  vi.resetModules();
  ctl.opens = [];
  ctl.applyStoredConfig = async () => {};
});
afterEach(() => vi.useRealTimers());

describe("registry acquire", () => {
  it("opens a serial once when two acquisitions race", async () => {
    const only = camera("A");
    ctl.list = async () => {
      await new Promise((r) => setTimeout(r, 5));
      return [only, camera("other")];
    };
    const { acquire } = await import("@orchestrator/registry");
    const [a, b] = await Promise.all([acquire("A"), acquire("A")]);
    expect(ctl.opens).toEqual(["A"]);
    expect(a!.camera).toBe(b!.camera);
    a!.release();
    expect(only.release).not.toHaveBeenCalled();
    b!.release();
    expect(only.release).toHaveBeenCalledTimes(1);
  });

  it("names a camera that cannot be set up, closes it and opens the others", async () => {
    const cams = [camera("A"), camera("B"), camera("C")];
    ctl.list = async () => cams;
    ctl.applyStoredConfig = async (c) => {
      if (c.serial === "B") throw new Error("config write refused");
    };
    const { acquire, acquireMany, openRefusal } = await import("@orchestrator/registry");
    const leases = await acquireMany(["A", "B", "C"]);
    expect([...leases.keys()]).toEqual(["A", "C"]);
    expect(openRefusal("B")).toBe("Camera B was not set up: config write refused");
    expect(cams.map((c) => c.release.mock.calls.length)).toEqual([0, 1, 0]);

    ctl.list = async () => [camera("B")];
    await expect(acquire("B")).rejects.toThrow("Camera B was not set up: config write refused");
    ctl.list = async () => [];
    expect(await acquire("B")).toBeNull();
    expect(openRefusal("B")).toBeUndefined();
  });

  it("releases earlier leases when a later serial's discovery throws", async () => {
    const a = camera("A");
    let passes = 0;
    ctl.list = async () => {
      if (++passes > 1) throw new Error("bus reset");
      return [a];
    };
    const { acquireMany } = await import("@orchestrator/registry");
    await expect(acquireMany(["A", "B"])).rejects.toThrow("bus reset");
    expect(a.release).toHaveBeenCalledTimes(1);
  });

  it("releaseAll waits for an open in flight", async () => {
    let finishList!: () => void;
    const cam = camera("A");
    ctl.list = () => new Promise((r) => (finishList = () => r([cam])));
    const { acquire, releaseAll } = await import("@orchestrator/registry");
    const lease = acquire("A");
    await new Promise((r) => setTimeout(r, 0));
    let released = false;
    const all = releaseAll().then(() => (released = true));
    await new Promise((r) => setTimeout(r, 5));
    expect(released).toBe(false);
    finishList();
    await all;
    await lease;
    expect(cam.release).toHaveBeenCalledTimes(ctl.opens.length);
  });

  it("closeRegistry closes open cameras before a slow discovery settles", async () => {
    const a = camera("A");
    let finishList!: () => void;
    let pass = 0;
    ctl.list = () => ++pass === 1
      ? Promise.resolve([a])
      : new Promise((r) => (finishList = () => r([camera("B")])));
    const { acquire, closeRegistry } = await import("@orchestrator/registry");
    const lease = await acquire("A");
    const pending = acquire("B");
    await new Promise((r) => setTimeout(r, 0));
    const closing = closeRegistry();
    await new Promise((r) => setTimeout(r, 0));
    expect(a.release).toHaveBeenCalledTimes(1);
    finishList();
    await closing;
    expect(await pending).toBeNull();
    lease!.release();
    expect(a.release).toHaveBeenCalledTimes(1);
  });

  it("refuses opens after closeRegistry", async () => {
    const list = vi.fn(async () => [camera("A")]);
    ctl.list = list;
    const { acquire, closeRegistry } = await import("@orchestrator/registry");
    await closeRegistry();
    expect(await acquire("A")).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });
});

describe("retryUntil", () => {
  it("stops waiting when aborted", async () => {
    vi.useFakeTimers();
    const { retryUntil } = await import("@orchestrator/registry");
    const controller = new AbortController();
    const attempt = vi.fn(async () => null);
    const result = retryUntil(attempt, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(600);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBeNull();
    expect(attempt).toHaveBeenCalledTimes(2);
  });
});
