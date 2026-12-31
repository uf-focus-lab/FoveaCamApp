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
const clock = vi.hoisted(() => ({ ms: 0 }));
vi.mock("@orchestrator/time-align", async (original) => ({ ...await original<object>(), hostNowNs: () => BigInt(clock.ms) * 1_000_000n }));
vi.mock("@orchestrator/diagnostics", async (original) => ({ ...await original<object>(), report }));
import { createTriggerSync } from "@orchestrator/trigger-sync";
import { exposureFollower } from "@orchestrator/camera-settings";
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
  async function engaged(set: { L?: object; R?: object } = {}, engages = true) {
    clock.ms = 0;
    report.mockClear();
    const order: string[] = [], records = new Set<(record: object) => void>(), published: Record<string, unknown> = {};
    const camera = (serial: string) => ({ serial, exposure: 8000, gain: 0, frame_rate_range: { max: 1000 }, getFeature: () => "" });
    const L = Object.assign(camera("L"), set.L), R = Object.assign(camera("R"), set.R);
    const motion = { onExposure: (cb: (record: object) => void) => (records.add(cb), () => records.delete(cb)), onFault: () => () => {} };
    const triple = { settleTimeUs: 0, leases: { L: { camera: L }, R: { camera: R } } }, controller = { connected: true, enabled: true };
    const sync = createTriggerSync({
      triple: () => triple as never, controller: () => controller, motion: () => motion as never,
      expose: ({ pulseUs }) => (order.push(`expose ${pulseUs}`), () => order.push("stop")),
      poseReady: () => true, intent: () => true, now: () => clock.ms, publish: (patch) => void Object.assign(published, patch),
    });
    sync.setActive(true);
    sync.tick();
    if (engages) await vi.waitFor(() => expect(sync.engaged).toBe(true));
    else await vi.waitFor(() => expect(published.trigger_blocked).toBeTruthy());
    if (engages) order.length = 0;
    const edit = (us: number) => exposureFollower("L")!.change(() => { order.push(`write ${us}`); L.exposure = R.exposure = us; });
    const tell = (status: string, times: number, triggerNs: bigint | null) => { for (let i = 0; i < times; i++) for (const cb of [...records]) cb({ cameras: ["L", "R"], status, reason: null, triggerNs, releaseNs: null }); };
    const fail = (times: number, triggerNs: bigint | null = null) => tell("Timeout", times, triggerNs);
    const good = (triggerNs: bigint | null = null) => tell("Ok", 1, triggerNs);
    return { sync, order, L, R, published, edit, fail, good, pass: (ms: number) => { clock.ms += ms; } };
  }

  it("stops, sets both cameras, and exposes once with the new pulse; its save and a gain restart nothing", async () => {
    const { sync, order, L, edit } = await engaged();
    expect(exposureFollower("R")).toBe(exposureFollower("L"));
    await edit(12_000);
    expect(order).toEqual(["stop", "write 12000", "expose 12000"]);
    L.gain = 30;
    for (const tell of saved) tell();
    await edit(5000);
    expect(order.slice(3)).toEqual(["stop", "write 5000", "expose 5000"]);
    await sync.stop();
    expect(exposureFollower("L")).toBeUndefined();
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
    fail(TRIGGER_FAULT_STREAK);
    await vi.waitFor(() => expect(sync.engaged).toBe(false));
    expect(published.trigger_blocked).toMatch("hardware trigger fault");
  });

  it("that a frame failed under is no news, though the frame is told of once the edit has settled; a later one is", async () => {
    const { sync, edit, fail, good, pass } = await engaged();
    pass(1000);
    const settling = edit(5000);
    await Promise.resolve();
    fail(1);
    const during = BigInt(clock.ms) * 1_000_000n;
    pass(50);
    await settling;
    fail(1, during);
    expect(report).not.toHaveBeenCalled();
    pass(20);
    good();
    fail(1, during + 80_000_000n);
    expect(report.mock.calls).toEqual([["trigger-sync", "Exposure Timeout", "warning"]]);
    await sync.stop();
  });

  it("from 6 to 5 ms is settled by its first good exposure, which the mirrors may hold back past two periods", async () => {
    const { sync, L, R, edit, fail, good, pass } = await engaged({ L: { frame_rate_range: { max: 80 } }, R: { frame_rate_range: { max: 80 } } });
    await edit(6000);
    pass(1000);
    good();
    const asked = BigInt(clock.ms) * 1_000_000n, at = (ms: number) => asked + BigInt(ms) * 1_000_000n;
    const settling = edit(5000);
    pass(30);
    await settling;
    pass(16);
    good(at(20));
    fail(1, at(36));
    expect(report).not.toHaveBeenCalled();
    pass(14);
    good(at(50));
    fail(1, at(64));
    expect(report.mock.calls).toEqual([["trigger-sync", "Exposure Timeout", "warning"]]);
    expect([L.exposure, R.exposure]).toEqual([5000, 5000]);
    await sync.stop();
  });

  it("settles by the longer period, so a long frame under way is none of the new ones", async () => {
    const { sync, L, R, edit } = await engaged({ L: { exposure: 60_000 }, R: { exposure: 60_000 } });
    const from = performance.now();
    await edit(1000);
    expect(performance.now() - from).toBeGreaterThan(115);
    expect([L.exposure, R.exposure]).toEqual([1000, 1000]);
    await sync.stop();
  });

  it("asks again after a stop that threw", async () => {
    const { sync, order, edit } = await engaged();
    const push = vi.spyOn(order, "push").mockImplementationOnce(() => { throw new Error("no"); });
    await expect(edit(5000)).rejects.toThrow("no");
    push.mockRestore();
    expect(order).toEqual(["expose 8000"]);
    await edit(6000);
    expect(order.slice(1)).toEqual(["stop", "write 6000", "expose 6000"]);
    await sync.stop();
  });

  it("stopped while it settles, asks for nothing more", async () => {
    const { sync, order, edit } = await engaged();
    const settling = edit(6000), next = edit(7000);
    await Promise.resolve();
    await sync.stop();
    await Promise.all([settling, next]);
    expect(order.filter((step) => step.startsWith("expose"))).toEqual(["expose 6000"]);
    expect(order.at(-1)).toBe("write 7000");
  });

  it("that leaves the pair unequal ends trigger sync with that reason, not a wiring fault", async () => {
    const { sync, order, R, published } = await engaged();
    await exposureFollower("L")!.change(() => { R.exposure = 5000; });
    await vi.waitFor(() => expect(sync.engaged).toBe(false));
    expect(order.filter((step) => step !== "stop")).toEqual([]);
    expect(published.trigger_blocked).toBe("Left and Right exposures differ");
  });

  it.each([[{ R: { exposure: 5000 } }, "Left and Right exposures differ"],
    [{ R: { exposure_auto_available: true, exposure_auto: "Continuous" } }, "Exposure Auto is on"]])("is not begun over %o, told once, and is within a second once that is mended", async (set, reason) => {
    const { sync, order, R, published, pass } = await engaged(set, false);
    pass(1000);
    sync.tick();
    await new Promise((done) => setTimeout(done, 5));
    expect([sync.engaged, order, published.trigger_blocked]).toEqual([false, [], reason]);
    expect(report.mock.calls).toEqual([["trigger-sync", `Trigger sync is off: ${reason}`, "error"]]);
    Object.assign(R, { exposure: 8000, exposure_auto: "Off" });
    pass(999);
    sync.tick();
    await new Promise((done) => setTimeout(done, 5));
    expect(sync.engaged).toBe(false);
    pass(1);
    sync.tick();
    await vi.waitFor(() => expect(sync.engaged).toBe(true));
    await sync.stop();
  });
});
