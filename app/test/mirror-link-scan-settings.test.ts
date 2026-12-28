// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// How one eye's settings reach the other, the older keys and the limits.

import { describe, expect, it, vi } from "vitest";
vi.mock("@orchestrator/store-hub", () => ({ read: async () => ({}), update: async () => {} }));
import { mirrorLink } from "@modules/mirror-link/contract";
import { createScanSettings } from "@modules/mirror-link/scan-settings";

function make() {
  const state = structuredClone(mirrorLink.state) as any;
  const telemetry: any = {};
  const s = {
    state, onState() {},
    setState: (key: string, value: unknown) => void (state[key] = value),
    telemetry: (patch: object) => void Object.assign(telemetry, patch),
  } as any;
  return { state, telemetry, settings: createScanSettings({ s, publishScanGeometry() {} }) };
}
const by = "operator" as any;

describe("MirrorLink's settings", () => {
  it("linked take the left eye's for both, unlinked each eye's own", () => {
    const { state, settings } = make();
    const profiles = () => structuredClone(state.scan_profiles);
    settings.setScanLinked(true, "L", by);
    settings.editScanProfiles({ ...profiles(), L: { ...profiles().L, scan_hz: 12 } }, by);
    expect([state.scan_profiles.L.scan_hz, state.scan_profiles.R.scan_hz, state.scan_hz]).toEqual([12, 12, 12]);
    settings.setScanLinked(false, "L", by);
    settings.editScanProfiles({ ...profiles(), R: { ...profiles().R, scan_hz: 7 } }, by);
    expect([state.scan_profiles.L.scan_hz, state.scan_profiles.R.scan_hz, state.scan_hz]).toEqual([12, 7, 12]);
  });

  it("take their amplitude from the field of view until one is set by hand", () => {
    const fov = [{ x: .02, y: .02 }, { x: .02, y: .02 }];
    const fresh = make();
    fresh.settings.takeDefaults(fov);
    expect(fresh.state.scan_amp).toBe(fresh.telemetry.scan_amp_default);
    const { state, settings } = make();
    const { L, R } = state.scan_profiles;
    settings.editScanProfiles({ L: { ...L, scan_amp: 1.25 }, R: { ...R, scan_amp: 1.25 } }, by);
    settings.takeDefaults(fov);
    expect(state.scan_profiles.L.scan_amp).toBe(1.25);
  });

  it("name what a display edit changed", () => {
    const { state, settings } = make();
    const { rectify } = state.display_profiles.L;
    expect(settings.editDisplay("L", { rectify: !rectify }, by)).toEqual({ rectifyChanged: true, gainsChanged: false });
    expect(settings.editDisplay("L", { preview_gain: 3 }, by)).toEqual({ rectifyChanged: false, gainsChanged: true });
    expect(settings.editDisplay("L", { preview_gain: 3 }, by)).toEqual({ rectifyChanged: false, gainsChanged: false });
  });
});
