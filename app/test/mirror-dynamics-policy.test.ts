// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mirrorProfileId, resolveMirrorDynamics,
  type MirrorDynamicsProfile, type MirrorDynamicsRig,
} from "@lib/mirror-dynamics";
import { loadConversions, mirrorStaticHash, tripleConfigPath, watchMirrorDynamics, type CalibratedTriple } from "@orchestrator/calibration";
import { INTRINSIC_STORE, EXTRINSIC_STORE } from "@lib/calibration-records";

const store = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  listeners: new Map<string, () => void>(),
}));
vi.mock("core/Vision", () => ({ Undistort: class { constructor(readonly calibration: unknown) {} } }));
vi.mock("core/Regression", () => ({ default: class {
  fit(points: { x: number }[]) { return { parameters: { x: points.map(point => point.x) } }; }
} }));
vi.mock("@lib/marker", () => ({ findPinholeProjection: () => ({ A2H: {} }) }));
vi.mock("@orchestrator/camera", () => ({}));
vi.mock("@orchestrator/registry", () => ({}));
vi.mock("@orchestrator/store-hub", () => ({
  read: async (path: string[], fallback: unknown) => store.disk.get(path.join("/")) ?? fallback,
  list: async (dir: string) => [...store.disk.keys()].filter(k => k.startsWith(dir + "/")).map(k => k.split("/")[1]),
  subscribeDirectory(dir: string, fn: () => void) {
    store.listeners.set(dir, fn);
    return () => store.listeners.delete(dir);
  },
  subscribe(path: string[], fn: () => void) {
    const key = path.join("/");
    store.listeners.set(key, fn);
    return () => store.listeners.delete(key);
  },
}));

afterEach(() => {
  vi.useRealTimers();
  store.disk.clear();
  store.listeners.clear();
});

const now = 1_790_000_000_000;
const rig: MirrorDynamicsRig = {
  controllerSerial: "controller", cameraSerials: { L: "left", R: "right" },
  staticHash: "a".repeat(32), firmware: "2.6.3", lpf: 120, bias: 90, dv: 170,
};
function pair(staticHash = rig.staticHash) {
  const axis = () => ({
    resonanceHz: 320, q: 10, resonanceBoundsHz: [310, 330] as const, qBounds: [9, 11] as const,
    delayUs: 100, timingUncertaintyUs: 30, residualRad: 0.0001,
  });
  const eye = (side: "L" | "R") => ({
    side, cameraSerial: rig.cameraSerials[side], sourceHash: "a".repeat(64),
    fittedAtMs: now - 1000, expiresAtMs: now + (side === "L" ? 1000 : 500),
    x: axis(), y: axis(),
  });
  return {
    schema: "mirror-dynamics/120/v1", source: "physical", staticHash, firmware: rig.firmware,
    installation: {
      installationId: "assembly", boardRevision: "board", controllerSerial: "controller",
      hardware: { L: { mirrorId: "m1", driverId: "d1" }, R: { mirrorId: "m2", driverId: "d2" } },
    },
    bias: 90, lpf: 120, eyes: { L: eye("L"), R: eye("R") },
    limits: {
      voltageLimit: 170, maxSlewVoltsPerMs: 8, maxTimingErrorUs: 50, maxErrorRad: 0.001,
      maxMechanicalTiltRad: 0.1, settlingUs: 5000,
    },
    validation: {
      holdoutHash: "b".repeat(64), reportHash: "c".repeat(64),
      maxErrorRad: 0.0005, maxTimingErrorUs: 40, stopVerified: true, pairVerified: true,
    },
  } satisfies MirrorDynamicsProfile;
}
async function binding(profile: MirrorDynamicsProfile) {
  return { ...structuredClone(profile.installation), revision: await mirrorProfileId(profile) };
}

describe("120 Hz shadow qualification", () => {
  it("pins the complete profile, including limits, to the first expiry", async () => {
    const p = pair();
    const token = await binding(p);
    const result = await resolveMirrorDynamics(rig, token, p, now);
    if (result.mode !== "qualified") throw new Error(result.reason);
    p.eyes.L.x.q++;
    expect(result.eyes.L.x.q).toBe(10);
    expect(result.expiresAtMs).toBe(now + 500);
    expect(Object.isFrozen(result.profile.limits)).toBe(true);
    expect((await resolveMirrorDynamics(rig, token, p, now)).mode).toBe("baseline");
  });

  it("requires the same rig, firmware, optical mapping and both physical units", async () => {
    const p = pair();
    const token = await binding(p);
    for (const changed of [
      { controllerSerial: undefined }, { firmware: "2.6.4" }, { staticHash: "b".repeat(32) },
      { cameraSerials: { L: "right", R: "left" } }, { bias: 80 },
    ]) {
      expect((await resolveMirrorDynamics({ ...rig, ...changed }, token, p, now)).mode).toBe("baseline");
    }
    const replaced = { ...token, hardware: { ...token.hardware, L: { ...token.hardware.L, mirrorId: "replacement" } } };
    expect((await resolveMirrorDynamics(rig, replaced, p, now)).mode).toBe("baseline");
  });

  it("falls back on unqualified data even when the revision matches", async () => {
    const p = pair();
    for (const invalid of [
      { ...p, eyes: { L: p.eyes.L } },
      { ...p, source: "simulation" },
      { ...p, validation: { ...p.validation, stopVerified: false } },
      { ...p, validation: { ...p.validation, holdoutHash: p.eyes.L.sourceHash } },
      { ...p, limits: { ...p.limits, maxSlewVoltsPerMs: 9 } },
      { ...p, limits: { ...p.limits, maxTimingErrorUs: 25 } },
    ] as MirrorDynamicsProfile[]) {
      expect((await resolveMirrorDynamics(rig, await binding(invalid), invalid, now)).mode).toBe("baseline");
    }
    expect((await resolveMirrorDynamics(rig, await binding(p), p, now + 500)).mode).toBe("baseline");
  });

  it("distinguishes missing evidence from a controller outside baseline", async () => {
    expect((await resolveMirrorDynamics(rig, null, null, now)).mode).toBe("baseline");
    expect((await resolveMirrorDynamics({ ...rig, lpf: 250 }, null, null, now)).mode).toBe("inhibited");
  });
});

describe("mirror dynamics lease", () => {
  const settings = { bias: 90, dv: 170, lpf: 120, firmware: { major: 2, minor: 6, patch: 3, compatible: true } };
  const dataset = (offset = 0) => Array.from({ length: 10 }, (_, x) => ({ angle: { x }, voltage: { x: x + offset } }));
  async function setup() {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const camera = (serial: string) => ({ vendor: "V", model: "M", serial });
    const leases = { L: { camera: camera("left") }, R: { camera: camera("right") }, C: { camera: camera("wide") } } as CalibratedTriple["leases"];
    const { L, C, R } = leases;
    const configPath = await tripleConfigPath(L.camera, C.camera, R.camera);
    const config = configPath.join("/");
    const active = "mirror-dynamics/active/" + configPath[1];
    store.disk.set(config, { baseline_mm: 200 });
    store.disk.set(EXTRINSIC_STORE + "/V_M_left", dataset());
    store.disk.set(EXTRINSIC_STORE + "/V_M_right", dataset());
    const inputs = await loadConversions(L.camera, C.camera, R.camera);
    const triple = { configPath, baselineMm: 200, leases, inputs } as CalibratedTriple;
    const p = pair(await mirrorStaticHash(triple));
    const token = await binding(p);
    store.disk.set(active, token);
    const path = "mirror-dynamics/profiles/" + token.revision;
    store.disk.set(path, p);
    const revoked = vi.fn();
    const lookup = () => watchMirrorDynamics(triple, { serialNumber: "controller" }, settings, revoked);
    return { triple, path, active, config, revoked, lookup };
  }
  it.each(["expiry", "revocation", "profile edit", "drift edit"])("invalidates once on %s", async reason => {
    const { lookup, path, active, config, revoked } = await setup();
    const watch = await lookup();
    expect(watch.decision.mode).toBe("qualified");
    vi.advanceTimersByTime(499);
    expect(revoked).not.toHaveBeenCalled();
    if (reason === "expiry") vi.advanceTimersByTime(1);
    else store.listeners.get(reason === "revocation" ? active : reason === "profile edit" ? path : config)!();
    vi.advanceTimersByTime(500);
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(store.listeners.size).toBe(0);
    watch.dispose();
  });

  it("rejects a drift edit before first start without a subscription at edit time", async () => {
    const { config, lookup } = await setup();
    store.disk.set(config, { baseline_mm: 200, drift_l: { x: 0.01, y: 0 } });
    expect((await lookup()).decision.mode).toBe("baseline");
  });

  it.each(["drift", INTRINSIC_STORE, EXTRINSIC_STORE])("keeps the stale lease invalidated across restarts after %s", async dir => {
    const { config, lookup, revoked } = await setup();
    expect((await lookup()).decision.mode).toBe("qualified");
    if (dir === "drift") {
      store.disk.set(config, { baseline_mm: 200, drift_r: { x: 0, y: 0.01 } });
      store.listeners.get(config)!();
    } else {
      const id = "a".repeat(32);
      const [cameraKey, inner] = dir === INTRINSIC_STORE
        ? ["V_M_wide", { kind: "intrinsic", calibration: { camera_matrix: [1], sensor_size: {}, dist_coeffs: [], rvecs: [], tvecs: [] } }]
        : ["V_M_left", { kind: "extrinsic", dataset: dataset(1) }];
      store.disk.set(dir + "/" + id, { id, inner, outer: { created: "2026-12-01", associations: [{ cameraKey }] } });
      store.listeners.get(dir)!();
    }
    expect(revoked).toHaveBeenCalledOnce();
    expect((await lookup()).decision.mode).toBe("baseline");
    expect(store.listeners.size).toBe(0);
  });

  it("releases subscriptions on exit or on a stale static regression", async () => {
    const { triple, lookup, revoked } = await setup();
    const watch = await lookup();
    watch.dispose();
    triple.inputs.RE.A2V.parameters.x[0]++;
    expect((await lookup()).decision.mode).toBe("baseline");
    vi.advanceTimersByTime(1000);
    expect(revoked).not.toHaveBeenCalled();
    expect(store.listeners.size).toBe(0);
  });
});
