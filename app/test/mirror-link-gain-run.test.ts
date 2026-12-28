// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Which gain each camera is given, when, and that each gets its own back.

import { describe, expect, it, vi } from "vitest";
import type { Eye } from "@lib/eyes";

const calls: unknown[][] = [];
vi.mock("@orchestrator/camera-settings", () => ({
  recordCameraSettings: (serial: string, { gain }: { gain: number }) => void calls.push(["record", serial, gain]),
  cameraSettingsRestored: (serial: string) => void calls.push(["restored", serial]),
}));
vi.mock("@orchestrator/store-hub", () => ({ read: async () => ({}), update: async () => {} }));
import { mirrorLink, type ScanMode } from "@modules/mirror-link/contract";
import { createGainRun, type GainRunDeps } from "@modules/mirror-link/gain-run";

/** Cameras L at 3 dB and R at 5 dB, linked displays off, one gain per doing. */
function make({ previewL = 4 as number | null, range = { min: 0, max: 24 } } = {}) {
  calls.length = 0;
  const state = structuredClone(mirrorLink.state) as any;
  state.display_synced = false;
  state.display_profiles.L.preview_gain = previewL;
  state.display_profiles.R.preview_gain = 6;
  for (const side of ["L", "R"]) Object.assign(state.display_profiles[side].scan_gains, { ellipse: 10, zigzag: 12 });
  const lease = (side: Eye, own: number) => {
    let gain = own;
    return {
      camera: { serial: side, gain_range: range, gain_auto: "Off" as const,
        get gain() { return gain; }, set gain(dB) { calls.push(["gain", side, dB]); gain = dB; } },
      reconfigure: async (write: () => void) => write(),
    };
  };
  let flown: Record<Eye, ScanMode> | null = null, leases: ReturnType<NonNullable<GainRunDeps["cameras"]>> = { L: lease("L", 3), R: lease("R", 5) };
  const gains = createGainRun({
    s: { state, setState: (key: string, value: unknown) => void (state[key] = value), telemetry() {} } as any,
    settings: { tell: () => {}, setDisplayProfiles: p => void (state.display_profiles = p), saveDisplay() {} },
    cameras: () => leases,
    flown: () => flown,
    writing: side => void calls.push(["writing", side]),
  });
  return { state, gains, fly: (eyes: typeof flown) => { flown = eyes; }, release: () => { leases = null; } };
}
const written = () => calls.filter(([what]) => what === "gain");

describe("the gain run", () => {
  it("writes the preview gain, each pattern's, the preview's again, and gives each camera its own back", async () => {
    const { gains, fly } = make();
    expect(gains.open()).toBe(true);
    await gains.apply();
    fly({ L: "ellipse", R: "zigzag" });
    await gains.apply();
    fly(null);
    await gains.apply("preview");
    await gains.restore();
    const write = (side: string, dB: number, own: number) =>
      [["writing", side], ["record", side, own], ["gain", side, dB], ["writing", side]];
    expect(calls).toEqual([
      ...write("L", 4, 3), ...write("R", 6, 5),
      ...write("L", 10, 3), ...write("R", 12, 5),
      ...write("L", 4, 3), ...write("R", 6, 5),
      ["gain", "L", 3], ["restored", "L"], ["gain", "R", 5], ["restored", "R"],
    ]);
  });

  it("writes nothing twice, nor after it closed", async () => {
    const { gains, fly } = make();
    gains.open();
    await gains.apply();
    await gains.apply();
    expect(written()).toEqual([["gain", "L", 4], ["gain", "R", 6]]);
    gains.close();
    fly({ L: "ellipse", R: "ellipse" });
    await gains.apply();
    expect(written()).toHaveLength(2);
  });

  it("takes a gain never set from the camera, and one past its range to the limit", async () => {
    const { state, gains } = make({ previewL: null, range: { min: 0, max: 5.5 } });
    gains.open();
    expect(state.display_profiles.L.preview_gain).toBe(3);
    await gains.apply();
    expect(state.display_profiles.R.preview_gain).toBe(5.5);
    expect(written()).toEqual([["gain", "L", 3], ["gain", "R", 5.5]]);
  });

  it("restores nothing on cameras already gone", async () => {
    const { gains, release } = make();
    gains.open();
    release();
    await gains.restore();
    expect(calls).toEqual([]);
  });
});
