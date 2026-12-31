// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import type { LeaseFault } from "@orchestrator/motion-node";

vi.mock("@orchestrator/camera-trigger", () => ({
  armTrigger: async () => {}, disarmTrigger: async () => {}, readTriggerConfig: () => ({}),
  hasMeasuredFoveaReadout: () => false, FOVEA_READOUT_US: 0,
}));
vi.mock("@orchestrator/camera", () => ({ cameraConfigPath: () => ["cameras"] }));
const saved = vi.hoisted(() => new Set<() => void>());
vi.mock("@orchestrator/store-hub", async (original) => ({ ...await original<object>(), subscribe: (_: unknown, cb: () => void) => (saved.add(cb), () => saved.delete(cb)) }));
const report = vi.hoisted(() => vi.fn());
vi.mock("@orchestrator/diagnostics", async (original) => ({ ...await original<object>(), report }));
import { createTriggerSync } from "@orchestrator/trigger-sync";
import { exposureChange } from "@orchestrator/camera-settings";
import { TRIGGER_FAULT_STREAK } from "@lib/trigger-sync";

const lease = { camera: { exposure: 1000, frame_rate_range: { max: 100 }, getFeature: () => "" } };

it.each([
  [{ source: "planner", kind: "hostStale", lane: null, detail: "host unresponsive" }, "Stopped: the app stalled"],
  [{ source: "actuation", kind: "halted", detail: "off" }, "controller or camera pair detached"],
])("a fault that ends the programs (%o) disengages at once, and a woken eye engages anew", async (fault, reason) => {
  const listeners = new Set<(fault: LeaseFault) => void>(), stopped = vi.fn(), published: Record<string, unknown> = {};
  const motion = { onExposure: () => () => {}, onFault: (cb: (fault: LeaseFault) => void) => (listeners.add(cb), () => listeners.delete(cb)) };
  const triple = { settleTimeUs: 0, leases: { L: lease, R: lease } }, controller = { connected: true, enabled: true };
  const expose = vi.fn(() => stopped);
  const sync = createTriggerSync({
    triple: () => triple as never, controller: () => controller, motion: () => motion as never, expose,
    poseReady: () => true, intent: () => true, now: () => 0, publish: (patch) => void Object.assign(published, patch),
  });
  sync.setActive(true);
  sync.tick();
  await vi.waitFor(() => expect(sync.engaged).toBe(true));
  for (const tell of [...listeners]) tell(fault as LeaseFault);
  expect(stopped).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(sync.engaged).toBe(false));
  expect(published).toMatchObject({ trigger: null, trigger_blocked: reason });
  expect(report).not.toHaveBeenCalled();
  sync.tick();
  await vi.waitFor(() => expect(expose).toHaveBeenCalledTimes(2));
});

describe("an exposure edit under trigger sync", () => {
  async function engaged() {
    let now = 0;
    const order: string[] = [], records = new Set<(record: object) => void>(), published: Record<string, unknown> = {};
    const camera = (serial: string) => ({ serial, exposure: 8000, gain: 0, frame_rate_range: { max: 1000 }, getFeature: () => "" });
    const L = camera("L"), R = camera("R");
    const motion = { onExposure: (cb: (record: object) => void) => (records.add(cb), () => records.delete(cb)), onFault: () => () => {} };
    const triple = { settleTimeUs: 0, leases: { L: { camera: L }, R: { camera: R } } }, controller = { connected: true, enabled: true };
    const sync = createTriggerSync({
      triple: () => triple as never, controller: () => controller, motion: () => motion as never,
      expose: ({ pulseUs }) => (order.push(`expose ${pulseUs}`), () => order.push("stop")),
      poseReady: () => true, intent: () => true, now: () => now, publish: (patch) => void Object.assign(published, patch),
    });
    sync.setActive(true);
    sync.tick();
    await vi.waitFor(() => expect(sync.engaged).toBe(true));
    order.length = 0;
    const edit = (us: number) => exposureChange("L")!(() => { order.push(`write ${us}`); L.exposure = R.exposure = us; });
    const fail = (times: number) => { for (let i = 0; i < times; i++) for (const tell of [...records]) tell({ cameras: ["L", "R"], status: "Timeout", reason: null, triggerNs: null, releaseNs: null }); };
    return { sync, order, L, published, edit, fail, pass: (ms: number) => { now += ms; } };
  }

  it("stops, sets both cameras, and exposes once with the new pulse; its save and a gain restart nothing", async () => {
    const { sync, order, L, edit } = await engaged();
    expect(exposureChange("R")).toBe(exposureChange("L"));
    await edit(12_000);
    expect(order).toEqual(["stop", "write 12000", "expose 12000"]);
    L.gain = 30;
    for (const tell of saved) tell();
    await edit(5000);
    expect(order.slice(3)).toEqual(["stop", "write 5000", "expose 5000"]);
    await sync.stop();
    expect(exposureChange("L")).toBeUndefined();
  });

  it("waits for the one before to settle", async () => {
    const { sync, order, edit } = await engaged();
    const first = edit(6000), second = edit(7000);
    await first;
    expect(order.filter((step) => step.startsWith("write"))).toEqual(["write 6000"]);
    await second;
    expect(order.at(-1)).toBe("expose 7000");
    await sync.stop();
  });

  it("is no wiring fault while it settles, nor just after; ten silent periods later the failures are", async () => {
    const { sync, published, edit, fail, pass } = await engaged();
    pass(10_000);
    const settling = edit(12_000);
    await Promise.resolve();
    fail(2 * TRIGGER_FAULT_STREAK);
    await settling;
    fail(2 * TRIGGER_FAULT_STREAK);
    expect(sync.engaged).toBe(true);
    pass(1000);
    fail(1);
    await vi.waitFor(() => expect(sync.engaged).toBe(false));
    expect(published.trigger_blocked).toMatch("hardware trigger fault");
  });
});
