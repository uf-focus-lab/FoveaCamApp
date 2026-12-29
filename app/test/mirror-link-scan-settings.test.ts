// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// How one eye's settings reach the other, the older keys and the limits.

import { beforeEach, describe, expect, it, vi } from "vitest";
const store = vi.hoisted(() => ({ doc: {} as Record<string, any> }));
vi.mock("@orchestrator/store-hub", () => ({
  read: async () => structuredClone(store.doc),
  update: async (_path: string[], fields: object) => void Object.assign(store.doc, structuredClone(fields)),
}));
import { mirrorLink } from "@modules/mirror-link/contract";
import { createScanSettings } from "@modules/mirror-link/scan-settings";

beforeEach(() => { store.doc = {}; });

function make() {
  const state = structuredClone(mirrorLink.state) as any;
  const telemetry: any = {};
  const s = {
    state, onState() {},
    setState: (key: string, value: unknown) => void (state[key] = value),
    telemetry: (patch: object) => void Object.assign(telemetry, patch),
  } as any;
  return { state, telemetry, settings: createScanSettings(s) };
}
const by = "operator" as any;
/** A field of view both ways, as `takeDefaults` is given it. */
const FOV = [{ x: .02, y: .02 }, { x: .02, y: .02 }];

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
    const fresh = make();
    fresh.settings.takeDefaults(FOV);
    expect(fresh.state.scan_amp).toBe(fresh.telemetry.scan_amp_default);
    const { state, settings } = make();
    const { L, R } = state.scan_profiles;
    settings.editScanProfiles({ L: { ...L, scan_amp: 1.25 }, R: { ...R, scan_amp: 1.25 } }, by);
    settings.takeDefaults(FOV);
    expect(state.scan_profiles.L.scan_amp).toBe(1.25);
  });

  it("edited between a failed opening and the next, keep what was set by hand, also on disk", async () => {
    const { state, settings } = make();
    const byHand = { zigzag_amp_x: 1.7, zigzag_amp_y: 1.2 };
    store.doc = {
      scan_profiles: { L: byHand, R: byHand },
      zigzag_amp_manual: { L: { zigzag_amp_x: true, zigzag_amp_y: false }, R: { zigzag_amp_x: true, zigzag_amp_y: false } },
    };
    const open = async () => {
      settings.enter(() => {});
      await settings.load();
      settings.takeDefaults(FOV);
      settings.preferences.flush();
    };
    await open();
    const { zigzag_amp_y: preset } = state.scan_profiles.L;
    expect([state.scan_profiles.L.zigzag_amp_x, preset === 1.2]).toEqual([1.7, false]);

    const { L, R } = state.scan_profiles;
    state.scan_profiles = { L: { ...L, scan_hz: 20, zigzag_amp_y: .9 }, R: { ...R, scan_hz: 20, zigzag_amp_y: .9 } };
    settings.enter(() => {});
    settings.watch!.scan_profiles!(state.scan_profiles, "scan_profiles", by);
    await open();
    for (const profile of [state.scan_profiles.R, store.doc.scan_profiles.R])
      expect(profile).toMatchObject({ zigzag_amp_x: 1.7, zigzag_amp_y: .9, scan_hz: 20 });
    const all = { zigzag_amp_x: true, zigzag_amp_y: true };
    expect(store.doc).toMatchObject({ zigzag_amp_manual: { L: all, R: all }, scan_amp_manual: false });
  });

  it("name what a display edit changed", () => {
    const { state, settings } = make();
    const { rectify } = state.display_profiles.L;
    expect(settings.editDisplay("L", { rectify: !rectify }, by)).toEqual({ rectifyChanged: true, gainsChanged: false });
    expect(settings.editDisplay("L", { preview_gain: 3 }, by)).toEqual({ rectifyChanged: false, gainsChanged: true });
    expect(settings.editDisplay("L", { preview_gain: 3 }, by)).toEqual({ rectifyChanged: false, gainsChanged: false });
  });
});
