// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels, origin } from "@lib/controller-codec";
import { calibrateDynamics } from "@modules/calibrate-dynamics/contract";
import type { ResourceSessionDefinition } from "@orchestrator/resource-session";
import type { TelemetryOf } from "@lib/orchestrator/protocol";

const rig = vi.hoisted(() => {
  const calls: string[] = [];
  const camera = (serial: string) => ({
    camera: {
      serial, getExposureMode: () => "Timed",
      exposure: 30_000, exposure_auto: "Continuous", gain: 5, gain_auto: "Continuous",
      gain_available: true, gain_auto_available: true, gain_range: { min: 0, max: 30 },
    },
    async reconfigure(fn: () => void) { fn(); },
    release() { calls.push("release " + serial); },
  });
  return {
    calls,
    leases: { L: camera("L"), C: camera("C"), R: camera("R") },
    connected: true,
    enabled: false,
    lpf: 120,
    failRestore: false,
  };
});

vi.mock("@orchestrator/resource-session", () => ({
  defineResourceSession: (_name: string, _contract: unknown, build: Function) => build,
}));
vi.mock("@orchestrator/controller-node", async () => {
  const { ActuationArbiter } = await import("@orchestrator/actuation");
  const { activeController } = await import("@orchestrator/controller");
  return { controllerNode: () => ({
    statsSnapshot: () => ({ trajectories: [] }),
    lease(kind: "visit") {
      const arbiter = new ActuationArbiter();
      arbiter.bind(activeController()!);
      return arbiter.acquire(kind);
    },
  }) };
});
vi.mock("@orchestrator/controller", () => {
  const controller = {
    get connected() { return rig.connected; },
    get enabled() { return rig.enabled; },
    rollingVisitCapable: true,
    serialNumber: "test-controller",
    streamSnapshot: () => [],
    visitTransport: () => ({ bias: 90, dv: 170 }),
    visitSettings: async () => ({ lpf: rig.lpf, firmware: { major: 2, minor: 6, patch: 0 } }),
    async enable() { rig.enabled = true; rig.calls.push("enable"); },
    async disable() { rig.enabled = false; rig.calls.push("disable"); },
  };
  return { activeController: () => controller };
});
vi.mock("@orchestrator/calibration", () => ({
  leaseCalibratedTriple: async () => ({ leases: rig.leases }),
}));
vi.mock("@modules/calibrate-dynamics/live-alignment", () => ({
  locateWideLed: async () => { throw new Error("No flashing LED in the wide view"); },
}));
vi.mock("@orchestrator/registry", () => ({
  matchTriple: async () => { rig.calls.push("lease"); return rig.leases; },
  retryUntil: (fn: () => unknown) => fn(),
}));
vi.mock("@orchestrator/visit-controller", () => ({
  probeVisits: async () => ({
    closed: true, run: 0, fault: 0,
    pose: [...channels(origin.left, 90, 170), ...channels(origin.right, 90, 170)],
  }),
}));
vi.mock("@modules/multi-fovea/planner/rig-cameras", () => ({
  snapshotVisitCamera: (camera: typeof rig.leases.L.camera) => ({ ...camera }),
  restoreVisitCamera(camera: typeof rig.leases.L.camera, original: typeof rig.leases.L.camera) {
    rig.calls.push("restore " + camera.serial);
    if (rig.failRestore && camera.serial === "R") throw new Error("Camera disappeared");
    Object.assign(camera, original);
  },
}));
vi.mock("@modules/calibrate-dynamics/live-camera", () => ({
  openLiveCamera: (lease: typeof rig.leases.L) => ({
    alignmentFrame: () => undefined,
    preview: () => ({ message: "LED ready", ready: true }),
    close: () => rig.calls.push("close " + lease.camera.serial),
  }),
}));

import calibrateDynamicsSession from "@modules/calibrate-dynamics/session";

const settings = { hz: 1000, dutyPct: 1, thresholdPct: 10, gainDb: 1, amplitudeV: 2 };

function startHarness(autoAlign = false) {
  const state = { ...calibrateDynamics.telemetry };
  const cleanups: Array<() => Promise<void>> = [];
  const fake = {
    resetTelemetry() { Object.assign(state, calibrateDynamics.telemetry); },
    telemetry(patch: Partial<TelemetryOf<typeof calibrateDynamics>>) { Object.assign(state, patch); },
  };
  const make = calibrateDynamicsSession({} as never, {} as never) as unknown as
    (session: typeof fake) => ResourceSessionDefinition<typeof calibrateDynamics>;
  const def = make(fake);
  def.activate({ defer: cb => cleanups.push(async () => { await cb(); }) } as Parameters<typeof def.activate>[0], {} as never);
  def.commands.prepare({ ...settings, autoAlign }, {} as never);
  return { state, dispose: async () => { for (const cb of cleanups.reverse()) await cb(); } };
}

afterEach(() => {
  rig.calls.length = 0;
  rig.enabled = false;
  rig.lpf = 120;
  rig.failRestore = false;
});

describe("Mirror Dynamics live restoration", () => {
  it("restores cameras without enabling mirrors when wide LED acquisition fails", async () => {
    const harness = startHarness(true);
    await vi.waitFor(() => expect(harness.state.message).toContain("No flashing LED"));
    expect(harness.state.phase).toBe("idle");
    expect(rig.calls).not.toContain("enable");
    expect(rig.calls).toContain("release C");
    await harness.dispose();
  });

  it("restores both cameras and releases every lease when the app closes during preview", async () => {
    const harness = startHarness();
    try {
      await vi.waitFor(() => expect(harness.state.phase).toBe("preview"));
      expect(rig.enabled).toBe(true);
      expect(rig.leases.L.camera.gain).toBe(1);
      expect(rig.leases.R.camera.exposure).toBe(1000);
    } finally {
      await harness.dispose();
    }
    expect(rig.enabled).toBe(false);
    expect(rig.leases.L.camera.gain).toBe(5);
    expect(rig.leases.R.camera.exposure).toBe(30_000);
    expect(rig.calls).toEqual(["lease", "enable", "disable", "close R", "restore R",
      "close L", "restore L", "release L", "release C", "release R"]);
    expect(harness.state.phase).toBe("idle");
  });

  it("reports incomplete restoration and still releases all other hardware", async () => {
    rig.failRestore = true;
    const harness = startHarness();
    try {
      await vi.waitFor(() => expect(harness.state.phase).toBe("preview"));
    } finally {
      await harness.dispose();
    }
    expect(harness.state.phase).toBe("fault");
    expect(harness.state.message).toContain("Camera disappeared");
    expect(rig.calls).toContain("restore L");
    expect(rig.calls).toContain("release R");
  });

  it("does not acquire cameras or enable the controller when the 120 Hz filter cannot be verified", async () => {
    rig.lpf = 250;
    const harness = startHarness();
    await vi.waitFor(() => expect(harness.state.message).toContain("verified 120 Hz"));
    await harness.dispose();
    expect(rig.calls).toEqual([]);
  });
});
