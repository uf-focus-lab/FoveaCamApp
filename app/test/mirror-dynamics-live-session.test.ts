// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, describe, expect, it, vi } from "vitest";
import { calibrateDynamics } from "@modules/calibrate-dynamics/contract";
import type { ResourceSessionDefinition } from "@orchestrator/resource-session";
import type { TelemetryOf } from "@lib/orchestrator/protocol";

const rig = vi.hoisted(() => {
  const calls: string[] = [];
  const state = {};
  const camera = (serial: string) => ({
    camera: {
      serial, getExposureMode: () => "Timed", getFeatureInt: () => 64,
      exposure: 30_000, exposure_auto: "Continuous", gain: 5, gain_auto: "Continuous",
      gain_available: true, gain_auto_available: true, gain_range: { min: 0, max: 30 },
    },
    async reconfigure(fn: () => void) { fn(); },
    release() { calls.push("release " + serial); },
  });
  const stored = { x: { resonanceHz: { value: 317, min: 200, max: 600 }, q: 20, gainRadPerVolt: 0.001, delayUs: 40, tiltLimitRad: 0.1 } };
  return Object.assign(state, {
    calls,
    leases: { L: camera("L"), C: camera("C"), R: camera("R") },
    connected: true,
    found: ["L", "C", "R"],
    failRestore: false,
    stored: null as unknown,
    storedRecord: stored,
    follows: [] as unknown[],
    calibration: null as unknown,
    profile: "baseline",
    acquired: [] as unknown[],
    /** Volts the modelled mirror sticks at, as if a lane never got there. */
    stuck: null as { x: number; y: number } | null,
    /** The motion node's operator latch, and the controller's disarm listeners and last reason. */
    permitted: true,
    disarmListeners: new Set<(reason: string) => void>(),
    faultListeners: new Set<(fault: unknown) => void>(),
    lastDisarm: "none",
  });
});

vi.mock("@orchestrator/store-hub", () => ({ read: async () => null, update: async () => {} }));
vi.mock("@orchestrator/resource-session", () => ({
  defineResourceSession: (_name: string, _contract: unknown, build: Function) => build,
}));
vi.mock("@orchestrator/motion-node", async original => ({
  ...await original<object>(),
  releaseMotionLeases: async () => {},
  motionNode: () => ({
    get actuationPermitted() { return rig.permitted; },
    acquire(owner: string, opts: unknown) {
      rig.calls.push("acquire " + owner);
      rig.acquired.push(opts);
      let last: Record<string, { x: number; y: number }> = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };
      return {
        setCalibration(calibration: unknown) { rig.calibration = calibration; },
        async energize() { rig.calls.push("energize"); },
        follow(eye: "L" | "R", target: { volts: { x: number; y: number } }) {
          rig.follows.push([eye, target]);
          last = { ...last, [eye]: target.volts };
        },
        // A live follow streams holding segments without end: never `held`.
        poseAt: () => {
          const eye = (v: { x: number; y: number }, stuck: boolean) =>
            ({ held: false, volts: v, mirror: { volts: stuck && rig.stuck ? rig.stuck : v, rate: { x: 0, y: 0 } } });
          return { left: eye(last.L, true), right: eye(last.R, false) };
        },
        visits() {},
        limits: () => null,
        halt() { rig.calls.push("halt"); },
        onExposure: () => () => {},
        onFault: (cb: (fault: unknown) => void) => { rig.faultListeners.add(cb); return () => rig.faultListeners.delete(cb); },
        async release() { rig.calls.push("release motion"); },
      };
    },
  }),
}));
vi.mock("@orchestrator/controller", () => {
  const controller = {
    get connected() { return rig.connected; },
    serialNumber: "test-controller",
    firmware: { major: 4, minor: 3, patch: 0 },
    get grant() { return { profile: rig.profile, grant: "refused" }; },
    get state() { return { disarm: rig.lastDisarm }; },
    enabled: true,
    onDisarmed(cb: (reason: string) => void) { rig.disarmListeners.add(cb); return () => rig.disarmListeners.delete(cb); },
  };
  return { activeController: () => controller };
});
vi.mock("@orchestrator/calibration", () => ({
  leaseCalibratedTriple: async () => ({ leases: rig.leases, undistort: { focal: { x: 1000, y: 1000 } } }),
  rawMotionCalibration: () => ({ id: "identity", eyeModels: ["identity", "identity"] }),
}));
vi.mock("@orchestrator/controller-calibration", () => ({
  storedCalibrationFor: async () => rig.stored,
  saveToController: vi.fn(async () => ({})),
}));
vi.mock("@modules/calibrate-dynamics/live-alignment", () => {
  class WideMiss extends Error {
    constructor(message: string, readonly rejection: string, readonly candidates: unknown[], public detail: string) { super(message); }
  }
  return {
    WideMiss,
    locateWideLed: async () => { throw new WideMiss("Wide camera could not isolate the PWM LED", "none", [], "peak change 3/4095"); },
  };
});
vi.mock("@orchestrator/registry", () => ({
  matchTriple: async () => { rig.calls.push("lease"); return rig.leases; },
  connectedRoles: async () => new Map(rig.found.map(role => [role, role])),
  retryUntil: (fn: () => unknown) => fn(),
}));
vi.mock("@orchestrator/camera-settings", async original => ({
  ...await original<object>(),
  holdTriggeredCameras(leases: typeof rig.leases) {
    const held = (["L", "R"] as const).map(eye => [leases[eye].camera, { ...leases[eye].camera }] as const);
    return {
      async restore() {
        const failures: string[] = [];
        for (const [camera, original] of held) {
          rig.calls.push("restore " + camera.serial);
          if (rig.failRestore && camera.serial === "R") failures.push("R Camera disappeared");
          else Object.assign(camera, original);
        }
        return failures;
      },
      async restoreOrThrow() {
        const failures = await this.restore();
        if (failures.length) throw new Error("Cameras not restored: " + failures.join(", "));
      },
    };
  },
}));

vi.mock("@modules/calibrate-dynamics/live-camera", () => ({
  openLiveCamera: ({ serial }: { serial: string }) => ({
    size: { width: 64, height: 48, max: 4095 },
    preview: () => undefined,
    resetPreview() {},
    close: () => rig.calls.push("close " + serial),
  }),
}));

import calibrateDynamicsSession from "@modules/calibrate-dynamics/session";
import { rigBlock } from "@modules/calibrate-dynamics/hardware-rig";
import { inlineFrameWork } from "@modules/calibrate-dynamics/frame-work";

const settings = { hz: 1000, dutyPct: 1, thresholdPct: 10, gainDb: 1, amplitudeV: 0.5 };

function startHarness(autoAlign = false) {
  const state = { ...calibrateDynamics.telemetry };
  const cleanups: Array<() => Promise<void>> = [];
  const fake = {
    resetTelemetry() { Object.assign(state, calibrateDynamics.telemetry); },
    telemetry(patch: Partial<TelemetryOf<typeof calibrateDynamics>>) { Object.assign(state, patch); },
    frame() {},
  };
  const make = calibrateDynamicsSession(undefined, inlineFrameWork) as unknown as
    (session: typeof fake) => ResourceSessionDefinition<typeof calibrateDynamics>;
  const def = make(fake);
  def.activate({ defer: cb => cleanups.push(async () => { await cb(); }) } as Parameters<typeof def.activate>[0], {} as never);
  def.commands.prepare({ ...settings, autoAlign }, {} as never);
  return { state, def, dispose: async () => { for (const cb of cleanups.reverse()) await cb(); } };
}

afterEach(() => {
  rig.calls.length = 0;
  rig.follows.length = 0;
  rig.failRestore = false;
  rig.stored = null;
  rig.profile = "baseline";
  rig.acquired.length = 0;
  rig.stuck = null;
  rig.permitted = true;
  rig.lastDisarm = "none";
  rig.disarmListeners.clear();
  rig.faultListeners.clear();
  rig.leases.R.camera.gain_range = { min: 0, max: 30 };
  for (const lease of Object.values(rig.leases)) Object.assign(lease.camera, { exposure: 30_000, gain: 5 });
});

describe("Mirror Dynamics live session", () => {
  it("names what the rig lacks", async () => {
    expect(await rigBlock()).toBeNull();
    rig.found = ["C"];
    expect(await rigBlock()).toEqual({ code: "no_cameras", message: "Connect the L and R cameras" });
    rig.connected = false;
    expect(await rigBlock()).toMatchObject({ code: "no_controller" });
    rig.found = ["L", "C", "R"];
    rig.connected = true;
  });

  it("fails Aim at neutral when the wide view finds no LED and restores the rig on stop", async () => {
    const harness = startHarness(true);
    try {
      await vi.waitFor(() => expect(harness.state.steps.aim).toBe("failed"));
      expect(harness.state.aim?.views.C?.rejection).toBe("none");
      expect(harness.state.aim?.wideDetail).toContain("peak change 3/4095");
      expect(harness.state.message ?? "").not.toContain("could not isolate");
      expect(harness.state.steps.pattern).toBe("locked");
    } finally {
      await harness.dispose();
    }
    expect(rig.calls).toContain("release C");
    expect(rig.calls).toContain("release motion");
    expect(harness.state.phase).toBe("idle");
  });

  it("holds the mirrors at neutral in raw volts and releases the lease and cameras when the app closes", async () => {
    const harness = startHarness();
    try {
      await vi.waitFor(() => expect(harness.state.phase).toBe("running"));
      await vi.waitFor(() => expect(rig.follows.length).toBeGreaterThan(2));
      expect(rig.calibration).toMatchObject({ eyeModels: ["identity", "identity"] });
      expect(rig.acquired).toEqual([{ profile: "baseline" }]);
      expect(harness.state.rig?.profile).toBe("baseline");
      expect(rig.follows.every(([, target]) => (target as { volts: { x: number } }).volts.x === 0)).toBe(true);
      expect(rig.leases.L.camera.gain).toBe(1);
      expect(rig.leases.R.camera.exposure).toBe(1000);
    } finally {
      await harness.dispose();
    }
    expect(rig.leases.L.camera.gain).toBe(5);
    expect(rig.leases.R.camera.exposure).toBe(30_000);
    expect(rig.calls).toEqual(["lease", "acquire calibrate-dynamics", "energize", "halt", "release motion", "close R",
      "close L", "restore L", "restore R", "release L", "release C", "release R"]);
    expect(harness.state.phase).toBe("idle");
  });

  it("names the controller's cut when it disarms the mirrors mid-run, and before a run while its output stays off", async () => {
    const first = startHarness();
    try {
      await vi.waitFor(() => expect(first.state.phase).toBe("running"));
      await vi.waitFor(() => expect(rig.disarmListeners.size).toBe(1));
      rig.lastDisarm = "lease";
      rig.permitted = false;
      for (const cb of rig.disarmListeners) cb("lease");
      await vi.waitFor(() => expect(first.state.message).toBe("Controller cut the mirrors: host stalled"));
      expect(first.state.cut).toBe("lease");
      await vi.waitFor(() => expect(first.state.phase).toBe("idle"));
      expect(rig.calls).toContain("release motion");
    } finally {
      await first.dispose();
    }
    expect(rig.disarmListeners.size).toBe(0);
    rig.calls.length = 0;
    const second = startHarness();
    try {
      // A Start waits briefly for a just re-armed output before it names the cut.
      await vi.waitFor(() => expect(second.state.cut).toBe("lease"), { timeout: 4_000 });
      expect(second.state.message).toBe("Controller cut the mirrors: host stalled");
      expect(rig.calls).not.toContain("energize");
    } finally {
      await second.dispose();
    }
  });

  it("refuses to measure when the controller grants the lifted profile", async () => {
    rig.profile = "lifted";
    const harness = startHarness();
    await vi.waitFor(() => expect(harness.state.message).toContain("baseline profile"));
    expect(harness.state.rig?.profile).toBe("lifted");
    expect(harness.state.steps.aim).toBe("failed");
    expect(rig.calls).toContain("release motion");
    await harness.dispose();
  });

  it("shows the controller's mirror records for the leased cameras", async () => {
    rig.stored = { mirror: [rig.storedRecord, rig.storedRecord] };
    const harness = startHarness();
    try {
      await vi.waitFor(() => expect(harness.state.phase).toBe("running"));
      expect(harness.state.stored).toEqual({ L: rig.storedRecord, R: rig.storedRecord });
    } finally {
      await harness.dispose();
    }
  });

  it("reports incomplete restoration and still releases all other hardware", async () => {
    rig.failRestore = true;
    const harness = startHarness();
    try {
      await vi.waitFor(() => expect(harness.state.phase).toBe("running"));
    } finally {
      await harness.dispose();
    }
    expect(harness.state.phase).toBe("fault");
    expect(harness.state.message).toContain("Camera disappeared");
    expect(rig.calls).toContain("restore L");
    expect(rig.calls).toContain("release R");
    expect(rig.calls).toContain("release motion");
  });

  it("names the eye, target and pose when a mirror never settles, and restores the cameras", async () => {
    rig.stuck = { x: 0.2, y: -0.1 };
    const harness = startHarness();
    await vi.waitFor(() => expect(harness.state.phase).toBe("idle"), { timeout: 5_000 });
    expect(harness.state.steps.aim).toBe("failed");
    expect(harness.state.message).toMatch(/L mirror did not settle at \(0\.000, 0\.000\) V within 1\.5 s · command \(0\.000, 0\.000\) V, mirror \(0\.200, -0\.100\) V/);
    expect(rig.leases.L.camera.gain).toBe(5);
    expect(rig.leases.R.camera.exposure).toBe(30_000);
    expect(rig.calls).toEqual(expect.arrayContaining(["restore L", "restore R", "release motion", "release L", "release C", "release R"]));
    await harness.dispose();
  });

  it("restores the cameras already configured when a later camera refuses its setup", async () => {
    rig.leases.R.camera.gain_range = { min: 0, max: 0.5 };
    const harness = startHarness();
    await vi.waitFor(() => expect(harness.state.phase).toBe("idle"));
    expect(harness.state.message).toContain("R camera cannot set this gain");
    expect(rig.calls).toEqual(expect.arrayContaining(["restore L", "restore R", "release L", "release C", "release R"]));
    expect(rig.calls).not.toContain("acquire calibrate-dynamics");
    expect(rig.leases.L.camera.gain).toBe(5);
    await harness.dispose();
  });

  it.each([
    ["halted", { cut: "host", message: "Mirror output is off" }],
    ["closed", { cut: null, message: "The controller disconnected" }],
  ])("ends the run when the drivers go off (%s), so nothing moves once they can go on again", async (kind, shown) => {
    const harness = startHarness();
    try {
      await vi.waitFor(() => expect(rig.faultListeners.size).toBe(1));
      await vi.waitFor(() => expect(harness.state.phase).toBe("running"));
      const follows = rig.follows.length;
      for (const cb of rig.faultListeners) cb({ source: "actuation", kind, detail: "off" });
      await vi.waitFor(() => expect(harness.state.phase).toBe("idle"));
      expect(harness.state).toMatchObject(shown);
      expect(rig.follows).toHaveLength(follows);
      expect(rig.calls).toContain("release motion");
    } finally {
      await harness.dispose();
    }
  });

  it("restores the rig on Stop", async () => {
    const harness = startHarness();
    await vi.waitFor(() => expect(harness.state.phase).toBe("running"));
    await harness.def.commands.stop(undefined, {} as never);
    expect(harness.state.phase).toBe("idle");
    expect(rig.leases.L.camera.gain).toBe(5);
    expect(rig.calls).toEqual(expect.arrayContaining(["halt", "release motion", "restore L", "restore R", "release C"]));
    await harness.dispose();
  });

  it("refuses to save without a measurement", async () => {
    const harness = startHarness(true);
    await vi.waitFor(() => expect(harness.state.steps.aim).toBe("failed"));
    await expect(harness.def.commands.save({ eyes: ["L"] }, {} as never)).rejects.toThrow("No measurement");
    await harness.dispose();
  });
});
