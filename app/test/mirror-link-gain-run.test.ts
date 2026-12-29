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
import { mirrorLink } from "@modules/mirror-link/contract";
import { createGainRun, type Flies, type GainRunDeps } from "@modules/mirror-link/gain-run";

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
  let leases: ReturnType<NonNullable<GainRunDeps["cameras"]>> = { L: lease("L", 3), R: lease("R", 5) };
  const queued: (() => Promise<void>)[] = [];
  const gains = createGainRun({
    s: { state, setState: (key: string, value: unknown) => void (state[key] = value), telemetry() {} } as any,
    settings: { tell: () => {}, setDisplayProfiles: p => void (state.display_profiles = p), saveDisplay() {} },
    cameras: () => leases,
    writing: side => void calls.push(["writing", side]),
    queue: async op => void queued.push(op),
  });
  /** The opening's part, to its end. */
  const take = async () => {
    void gains.attach({ defer() {} });
    await queued.shift()?.();
  };
  return { state, gains, queued, take, release: () => { leases = null; } };
}
const written = () => calls.filter(([what]) => what === "gain");

describe("the gain run", () => {
  it("writes the preview gain, each pattern's, the preview's again, and gives each camera its own back", async () => {
    const { gains, take } = make();
    await take();
    await gains.apply({ L: "ellipse", R: "zigzag" });
    await gains.apply(null);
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
    const { gains, take } = make();
    await take();
    await gains.apply(null);
    expect(written()).toEqual([["gain", "L", 4], ["gain", "R", 6]]);
    gains.close();
    await gains.apply({ L: "ellipse", R: "ellipse" });
    expect(written()).toHaveLength(2);
  });

  it("asked many times before its turn writes once: the newest gain, for what flies by then", async () => {
    const { state, gains, queued, take } = make();
    await take();
    calls.length = 0;
    let flies: Flies = null;
    for (const dB of [7, 8, 9]) {
      state.display_profiles.L.scan_gains.ellipse = dB;
      gains.applySoon(() => flies);
    }
    expect([queued.length, written()]).toEqual([1, []]);
    flies = { L: "ellipse", R: "zigzag" };
    await queued[0]!();
    expect(written()).toEqual([["gain", "L", 9], ["gain", "R", 12]]);
    gains.applySoon(() => flies);
    expect(queued).toHaveLength(2);
  });

  it("takes a gain never set from the camera, and one past its range to the limit", async () => {
    const { state, take } = make({ previewL: null, range: { min: 0, max: 5.5 } });
    await take();
    expect(state.display_profiles.L.preview_gain).toBe(3);
    expect(state.display_profiles.R.preview_gain).toBe(5.5);
    expect(written()).toEqual([["gain", "L", 3], ["gain", "R", 5.5]]);
  });

  it("an opening left during its first gain write gives both cameras their own back", async () => {
    const { gains, queued } = make();
    const ends: (() => void | Promise<void>)[] = [];
    void gains.attach({ defer: end => void ends.push(end) });
    expect([ends.length, written()]).toEqual([1, []]);
    await queued.shift()!();
    expect(written()).toEqual([["gain", "L", 4], ["gain", "R", 6]]);
    calls.length = 0;
    void ends[0]!();
    await queued.shift()!();
    expect(written()).toEqual([["gain", "L", 3], ["gain", "R", 5]]);
    calls.length = 0;
    await gains.apply(null);
    expect(calls).toEqual([]);
  });

  it("restores nothing on cameras already gone", async () => {
    const { gains, release, take } = make();
    await take();
    calls.length = 0;
    release();
    await gains.restore();
    expect(calls).toEqual([]);
  });
});
