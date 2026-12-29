// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import type { LeaseFault } from "@orchestrator/motion-node";

vi.mock("@orchestrator/camera-trigger", () => ({
  enableHardwareTrigger: async () => {}, disableHardwareTrigger: async () => {}, readTriggerConfig: () => ({}),
  hasMeasuredFoveaReadout: () => false, FOVEA_READOUT_US: 0,
}));
vi.mock("@orchestrator/camera", () => ({ cameraConfigPath: () => ["cameras"] }));
vi.mock("@orchestrator/store-hub", () => ({ subscribe: () => () => {} }));
const report = vi.hoisted(() => vi.fn());
vi.mock("@orchestrator/diagnostics", async (original) => ({ ...await original<object>(), report }));
import { createTriggerSync } from "@orchestrator/trigger-sync";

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
