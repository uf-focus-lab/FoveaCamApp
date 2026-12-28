// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// When a stored mirror profile is trusted, and what ends the trust during a run.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mirrorProfileId, resolveMirrorDynamics,
  type MirrorDynamicsProfile, type MirrorDynamicsRig,
} from "@lib/mirror-dynamics";
import { EXTRINSIC_STORE } from "@lib/calibration-records";
import { mirrorSteeringHash, watchMirrorDynamics, type CalibratedTriple } from "@orchestrator/calibration";

const now = 1_790_000_000_000;
const rig: MirrorDynamicsRig = {
  controllerSerial: "controller", cameraSerials: { L: "left", R: "right" },
  staticHash: "a".repeat(32), firmware: "4.3.0", lpf: 120, bias: 90, dv: 170,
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
      { controllerSerial: undefined }, { firmware: "4.3.1" }, { staticHash: "b".repeat(32) },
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

type Inputs = CalibratedTriple["inputs"];
/** The parts of a loaded calibration that the hash could read. */
const inputs = (change: { left?: number; other?: number } = {}) => {
  const { left = 1, other = 1 } = change;
  const fit = (x: number) => ({ features: ["x"], targets: ["x"], expansions: [[1]], parameters: { x: [x] } });
  const eye = (x: number) => ({ V2A: fit(x), A2V: fit(other), A2H: fit(other), magnification: other });
  return {
    LE: eye(left), RE: eye(2), CI: { undistort: { calibration: { camera_matrix: [other] } } },
    config: { baseline_mm: other, drift_l: { x: other, y: 0 } },
  } as unknown as Inputs;
};

it("a profile depends on each eye's volts to angle, and on no lens, drift, baseline or image", async () => {
  const id = await mirrorSteeringHash({ inputs: inputs() });
  expect(await mirrorSteeringHash({ inputs: inputs({ other: 5 }) })).toBe(id);
  expect(await mirrorSteeringHash({ inputs: inputs({ left: 1.05 }) })).not.toBe(id);
});

describe("the profile pinned for a run", () => {
  const settings = { bias: 90, dv: 170, lpf: 120, firmware: { major: 4, minor: 3, patch: 0, compatible: true } };
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });

  async function setup({ inForce = inputs(), profile = true, lpf = 120 } = {}) {
    const triple = {
      configPath: ["triples", "abc"], inputs: inputs(),
      leases: { L: { camera: { serial: "left" } }, R: { camera: { serial: "right" } } },
    } as unknown as CalibratedTriple;
    const p = pair(await mirrorSteeringHash(triple)), token = await binding(p);
    const active = "mirror-dynamics/active/abc", path = "mirror-dynamics/profiles/" + token.revision;
    const disk = new Map<string, unknown>([[active, token], ...(profile ? [[path, p] as const] : [])]);
    const listeners = new Map<string, () => void>(), revoked = vi.fn(), key = (at: string | string[]) => [at].flat().join("/");
    const listen = (at: string | string[], fn: () => void) => { listeners.set(key(at), fn); return () => void listeners.delete(key(at)); };
    const watch = await watchMirrorDynamics(triple, { serialNumber: "controller" }, { ...settings, lpf }, revoked, {
      read: (async (at: string | string[], fallback: unknown) => disk.get(key(at)) ?? fallback) as never,
      subscribe: listen as never, subscribeDirectory: listen as never,
      steeringHash: () => mirrorSteeringHash({ inputs: inForce }),
    });
    return { watch, listeners, revoked, active, path };
  }

  it("ends at the first expiry", async () => {
    const { watch, listeners, revoked } = await setup();
    expect(watch.decision.mode).toBe("qualified");
    vi.advanceTimersByTime(499);
    expect(revoked).not.toHaveBeenCalled();
    vi.advanceTimersByTime(501);
    expect(revoked).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(0);
  });

  it("ends once when it is revoked, edited, or an extrinsic calibration is saved", async () => {
    for (const what of ["active", "path", "extrinsic"] as const) {
      const t = await setup(), changed = t.listeners.get(what === "extrinsic" ? EXTRINSIC_STORE : t[what])!;
      changed();
      changed();
      vi.advanceTimersByTime(1_000);
      expect(t.revoked, what).toHaveBeenCalledOnce();
      expect(t.listeners.size, what).toBe(0);
      vi.setSystemTime(now);
    }
  });

  it("is not trusted without its document, or when the steering in force is no longer the run's", async () => {
    for (const change of [{ profile: false }, { inForce: inputs({ left: 1.05 }) }]) {
      const { watch, listeners, revoked } = await setup(change);
      expect(watch.decision.mode).toBe("baseline");
      expect(listeners.size).toBe(0);
      vi.advanceTimersByTime(1_000);
      expect(revoked).not.toHaveBeenCalled();
      vi.setSystemTime(now);
    }
    const outside = await setup({ lpf: 250 });
    expect([outside.watch.decision.mode, outside.listeners.size]).toEqual(["inhibited", 0]);
  });

  it("says nothing once the run let it go", async () => {
    const { watch, listeners, revoked } = await setup();
    watch.dispose();
    vi.advanceTimersByTime(1_000);
    expect(revoked).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });
});
