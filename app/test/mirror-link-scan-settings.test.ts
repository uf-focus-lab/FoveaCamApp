// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// How one eye's settings reach the other, a direct write and the limits.

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
const store = vi.hoisted(() => ({ doc: {} as Record<string, any>, writes: 0 }));
vi.mock("@orchestrator/store-hub", () => ({
  read: async () => structuredClone(store.doc),
  async update(_path: string[], fields: object) { store.writes++; Object.assign(store.doc, structuredClone(fields)); },
}));
import { mirrorLink } from "@modules/mirror-link/contract";
import { readAlgorithms, readCheckerCapture } from "@modules/mirror-link/preferences";
import { createScanSettings } from "@modules/mirror-link/scan-settings";

beforeEach(() => { store.doc = {}; store.writes = 0; });

function make() {
  const state = structuredClone(mirrorLink.state) as any;
  const telemetry: any = {};
  const listeners: ((key: string, value: unknown, by: unknown) => void)[] = [];
  const s = {
    state, onState: (fn: typeof listeners[number]) => void listeners.push(fn),
    setState: (key: string, value: unknown) => void (state[key] = value),
    telemetry: (patch: object) => void Object.assign(telemetry, patch),
  } as any;
  const settings = createScanSettings(s);
  /** A client's write of one key. */
  const write = (key: string, value: unknown) => {
    state[key] = value;
    settings.takeLimits();
    for (const heard of listeners) heard(key, value, by);
    settings.takeLimits();
  };
  return {
    state, telemetry, settings, write,
    /** A client's write of some of the profiles. */
    scan({ L = {}, R = {} }: Partial<Record<"L" | "R", object>>) {
      const now = state.scan_profiles;
      write("scan_profiles", { L: { ...now.L, ...L }, R: { ...now.R, ...R } });
    },
    /** What is on disk once the edits are saved. */
    async saved() { await settings.preferences.open(); settings.preferences.flush(); return store.doc; },
  };
}
const by = "operator" as any;
const visit = () => ({ moved: vi.fn(), shown: vi.fn() });
const preferences = () => JSON.parse(readFileSync(new URL("./fixtures/mirror-link-preferences.json", import.meta.url), "utf8"));
/** A field of view both ways, as `takeDefaults` is given it. */
const FOV = [{ x: .02, y: .02 }, { x: .02, y: .02 }];

describe("MirrorLink's settings", () => {
  it("linked take the left eye's for both, unlinked each eye's own", () => {
    const { state, settings } = make();
    const profiles = () => structuredClone(state.scan_profiles);
    settings.setScanLinked(true, "L", by);
    settings.editScanProfiles({ ...profiles(), L: { ...profiles().L, scan_hz: 12 } }, by);
    expect([state.scan_profiles.L.scan_hz, state.scan_profiles.R.scan_hz]).toEqual([12, 12]);
    settings.setScanLinked(false, "L", by);
    settings.editScanProfiles({ ...profiles(), R: { ...profiles().R, scan_hz: 7 } }, by);
    expect([state.scan_profiles.L.scan_hz, state.scan_profiles.R.scan_hz]).toEqual([12, 7]);
  });

  it.each([
    ["the left eye alone", { L: { scan_hz: 12 } }, 12], ["the right eye alone", { R: { scan_hz: 7 } }, 7], ["both", { L: { scan_hz: 12 }, R: { scan_hz: 7 } }, 12],
  ])("linked, a write that changes %s reaches both", async (_what, patch, hz) => {
    const { state, scan, saved } = make();
    scan(patch);
    expect([state.scan_profiles.L.scan_hz, state.scan_profiles.R.scan_hz]).toEqual([hz, hz]);
    expect((await saved()).scan_profiles).toEqual(state.scan_profiles);
  });

  it("take their amplitude from the field of view until one is set by hand", () => {
    const fresh = make();
    fresh.settings.takeDefaults(FOV);
    expect(fresh.state.scan_profiles.R.scan_amp).toBe(fresh.telemetry.scan_amp_default);
    const { state, settings } = make();
    const { L, R } = state.scan_profiles;
    settings.editScanProfiles({ L: { ...L, scan_amp: 1.25 }, R: { ...R, scan_amp: 1.25 } }, by);
    settings.takeDefaults(FOV);
    expect(state.scan_profiles.L.scan_amp).toBe(1.25);
  });

  it("edited between a failed opening and the next, keep what was set by hand, also on disk", async () => {
    const byHand = { zigzag_amp_x: 1.7, zigzag_amp_y: 1.2 };
    store.doc = {
      scan_profiles: { L: byHand, R: byHand },
      zigzag_amp_manual: { L: { zigzag_amp_x: true, zigzag_amp_y: false }, R: { zigzag_amp_x: true, zigzag_amp_y: false } },
    };
    const { state, settings, write } = make();
    const open = async () => {
      settings.enter(visit());
      await settings.preferences.open();
      settings.takeDefaults(FOV);
      settings.preferences.flush();
    };
    await open();
    const { zigzag_amp_y: preset } = state.scan_profiles.L;
    expect([state.scan_profiles.L.zigzag_amp_x, preset === 1.2]).toEqual([1.7, false]);

    const { L, R } = state.scan_profiles;
    write("scan_profiles", { L: { ...L, scan_hz: 20, zigzag_amp_y: .9 }, R: { ...R, scan_hz: 20, zigzag_amp_y: .9 } });
    await open();
    for (const profile of [state.scan_profiles.R, store.doc.scan_profiles.R])
      expect(profile).toMatchObject({ zigzag_amp_x: 1.7, zigzag_amp_y: .9, scan_hz: 20 });
    const all = { zigzag_amp_x: true, zigzag_amp_y: true };
    expect(store.doc).toMatchObject({ zigzag_amp_manual: { L: all, R: all }, scan_amp_manual: false });
  });

  it.each([
    ["a gain", "display_profiles", (now: any) => ({ ...now, L: { ...now.L, preview_gain: 6.5 } }), "display_profiles"],
    ["an amplitude", "scan_profiles", (now: any) => ({ ...now, L: { ...now.L, scan_amp: .77 } }), "scan_profiles"],
    ["Verge", "verge", () => .3, null],
    ["the Auto Vergence time", "auto_vergence_timeout_s", () => 7, "auto_vergence_timeout_s"],
    ["a decoder's algorithm", "decoder_eyes", (now: any) => ({ ...now, L: { ...now.L, algorithm: "original" } }), "linear_algorithms"],
  ] as const)("hold %s edited while the app opens, before and after they are read", async (_what, key, edit, saved) => {
    for (const read of [false, true]) {
      store.doc = { ...preferences(), auto_vergence_timeout_s: 3, linear_algorithms: { L: "adaptive", R: "adaptive" } };
      const { state, settings, write } = make();
      settings.enter(visit());
      if (read) await settings.preferences.open();
      write(key, edit(state[key]));
      const taken = structuredClone(state[key]);
      await settings.preferences.open();
      settings.takeDefaults(FOV);
      settings.preferences.flush();
      const own = (value: any) => key === "scan_profiles" ? value.L.scan_amp : key === "display_profiles" ? value.L.preview_gain : value;
      expect(own(state[key])).toEqual(own(taken));
      if (saved === "linear_algorithms") expect(store.doc[saved].L).toBe("original");
      else if (saved) expect(own(store.doc[saved])).toEqual(own(taken));
      else expect(store.doc).not.toHaveProperty(key);
    }
  });

  it("edited before they are read, give way field by field to the saved ones", async () => {
    const doc = preferences(), { zigzag_amp_manual, scan_amp_manual } = doc;
    store.doc = structuredClone(doc);
    const { state, settings, scan, saved } = make();
    scan({ L: { scan_hz: 33 } });
    settings.preferences.flush();
    expect(store.writes).toBe(0);
    await settings.preferences.open();
    const { L, R } = doc.scan_profiles;
    expect(state.scan_profiles).toEqual({ L: { ...L, scan_hz: 33 }, R: { ...R, scan_hz: 33 } });
    expect(await saved()).toMatchObject({ scan_profiles: state.scan_profiles, zigzag_amp_manual, scan_amp_manual });
  });

  it("take at the opening what the process before this one wrote as it closed", async () => {
    store.doc = preferences();
    const { state, settings, scan } = make();
    await settings.preferences.load();
    scan({ L: { scan_phase: 1.5 } });
    settings.preferences.flush();
    expect(store.writes).toBe(0);
    const { scan_profiles: { L, R } } = store.doc;
    store.doc.scan_profiles = { L: { ...L, scan_hz: 41 }, R: { ...R, scan_hz: 41 } };
    await settings.preferences.open();
    settings.preferences.flush();
    for (const { scan_profiles } of [state, store.doc])
      expect(scan_profiles).toMatchObject({ L: { scan_hz: 41, scan_phase: 1.5 }, R: { scan_hz: 41, scan_phase: 1.5 } });
  });

  it("reach only the visit that is open, once, and are saved once whatever the number of visits", async () => {
    const { settings, write, state } = make(), first = visit(), second = visit();
    await settings.preferences.open();
    const gain = (preview_gain: number) => write("display_profiles", { ...state.display_profiles, L: { ...state.display_profiles.L, preview_gain } });
    const leave = settings.enter(first);
    leave();
    gain(3);
    write("scan_synced", false);
    settings.preferences.flush();
    expect([first.shown.mock.calls.length, first.moved.mock.calls.length, store.writes]).toEqual([0, 0, 1]);
    settings.enter(second);
    leave();
    gain(4);
    write("scan_synced", true);
    settings.preferences.flush();
    expect([first.shown.mock.calls.length, second.shown.mock.calls, second.moved.mock.calls.length, store.writes])
      .toEqual([0, [[{ rectifyChanged: false, gainsChanged: true }]], 1, 2]);
  });

  it("are read back and written unchanged, every key of them", async () => {
    const doc = preferences();
    store.doc = structuredClone(doc);
    const { state, settings, saved } = make();
    await settings.preferences.open();
    settings.takeDefaults(FOV);
    expect([state.scan_profiles, state.display_profiles]).toEqual([doc.scan_profiles, doc.display_profiles]);
    settings.preferences.save();
    expect(await saved()).toEqual(doc);
  });

  it("are saved once after a drag", async () => {
    vi.useFakeTimers();
    try {
      const { settings } = make();
      await settings.preferences.open();
      for (let gain = 4; gain <= 13; gain++) {
        settings.editDisplay("L", { preview_gain: gain }, by);
        vi.advanceTimersByTime(50);
      }
      expect(store.writes).toBe(0);
      vi.advanceTimersByTime(1000);
      expect([store.writes, store.doc.display_profiles.L.preview_gain]).toEqual([1, 13]);
    } finally { vi.useRealTimers(); }
  });

  it("keep a phase in [0, 2 pi) and a frequency to hundredths, also on disk", async () => {
    store.doc = { scan_profiles: { L: { scan_hz: 37.1234567 }, R: { scan_hz: 37.1234567 } } };
    const { state, settings, scan, saved } = make();
    await settings.preferences.open();
    expect(state.scan_profiles.L.scan_hz).toBe(37.12);
    scan({ L: { scan_hz: 42.9876543 } });
    for (const [phase, taken] of [[9, 9 - 2 * Math.PI], [-1, 2 * Math.PI - 1], [2 * Math.PI, 0]]) {
      scan({ L: { scan_phase: phase } });
      expect(state.scan_profiles.L.scan_phase).toBe(taken);
    }
    expect((await saved()).scan_profiles.L).toMatchObject({ scan_hz: 42.99, scan_phase: 0 });
  });

  it("tell the default and the slider's end from the field of view, and take no amplitude below zero", async () => {
    const { state, telemetry, settings, scan, saved } = make();
    scan({ L: { scan_amp: -1 } });
    expect(state.scan_profiles.L.scan_amp).toBe(0);
    settings.takeDefaults([{ x: .2, y: 13.2 * Math.PI / 180 }, { x: .2, y: 11 * Math.PI / 180 }]);
    expect([telemetry.scan_amp_default, telemetry.scan_amp_max]).toEqual([4.5, 27]);
    expect(await saved()).toMatchObject({ scan_amp_manual: true, scan_profiles: { L: { scan_amp: 0 } } });
  });

  it("stay automatic through an edit of anything else, also at the next start of the app", async () => {
    const first = make(), hz = (state: any, scan_hz: number) => ({ ...state.scan_profiles, R: { ...state.scan_profiles.R, scan_hz } });
    first.settings.takeDefaults([{ x: .2, y: .2 }, { x: .2, y: .2 }]);
    first.write("scan_synced", false);
    first.write("scan_profiles", hz(first.state, 70));
    expect((await first.saved()).scan_amp_manual).toBe(false);
    const { state, telemetry, settings, write, saved } = make();
    await settings.preferences.open();
    settings.takeDefaults([{ x: .1, y: .1 }, { x: .1, y: .1 }]);
    expect(state.scan_profiles.R).toMatchObject({ scan_hz: 70, scan_amp: telemetry.scan_amp_default });
    write("scan_profiles", { ...state.scan_profiles, R: { ...state.scan_profiles.R, scan_amp: 1.9 } });
    expect((await saved()).scan_amp_manual).toBe(true);
  });

  it("take each Snake axis from its field of view until it is set by hand, and again once reset", async () => {
    const { state, telemetry, settings, write, saved } = make();
    settings.takeDefaults([{ x: .04, y: .03 }, { x: .03, y: .02 }]);
    const [x, y] = telemetry.scan_zigzag_amp_default, own = telemetry.scan_zigzag_amp_default_eyes;
    expect([own.L[0] > own.R[0], x === own.R[0], y === own.R[1]]).toEqual([true, true, true]);
    expect(state.scan_profiles.L).toMatchObject({ zigzag_amp_x: x, zigzag_amp_y: y });
    write("scan_synced", false);
    expect(state.scan_profiles.L.zigzag_amp_x).toBe(own.L[0]);
    write("scan_profiles", { ...state.scan_profiles, R: { ...state.scan_profiles.R, zigzag_amp_x: 1.7 } });
    const none = { zigzag_amp_x: false, zigzag_amp_y: false };
    expect((await saved()).zigzag_amp_manual).toEqual({ L: none, R: { ...none, zigzag_amp_x: true } });
    settings.resetZigzagAmplitude("R", "zigzag_amp_x", by);
    expect(state.scan_profiles.R.zigzag_amp_x).toBe(own.R[0]);
    expect((await saved()).zigzag_amp_manual).toEqual({ L: none, R: none });
  });

  it.each([true, false])("keep the amplitudes set by hand in one write with the link (%s), also on disk", async (linked) => {
    const { state, settings, write, saved } = make();
    settings.takeDefaults(FOV);
    write("scan_synced", !linked);
    const own = { ...state.scan_profiles.R, scan_amp: .7, zigzag_amp_x: 1.7 };
    // Both are in the state before the first watcher hears of either.
    state.scan_profiles = { L: state.scan_profiles.L, R: own };
    write("scan_synced", linked);
    write("scan_profiles", state.scan_profiles);
    expect(state.scan_profiles.R).toMatchObject({ scan_amp: .7, zigzag_amp_x: 1.7 });
    expect(state.scan_profiles.L.scan_amp === .7).toBe(linked);
    expect(await saved()).toMatchObject({ scan_amp_manual: true, zigzag_amp_manual: { L: { zigzag_amp_x: linked }, R: { zigzag_amp_x: true } } });
  });

  it("split into two copies, and link again from the side named", async () => {
    const { state, settings, write, scan, saved } = make();
    scan({ L: { scan_hz: 22.2 } });
    settings.setScanLinked(false, "L", by);
    expect(state.scan_profiles.R).toEqual(state.scan_profiles.L);
    write("scan_profiles", { ...state.scan_profiles, R: { ...state.scan_profiles.R, scan_mode: "sawtooth", scan_phase: 1.7, saw_window: [.12, .68] } });
    const right = structuredClone(state.scan_profiles.R);
    settings.setScanLinked(true, "R", by);
    expect(state.scan_profiles).toEqual({ L: right, R: right });
    expect((await saved()).scan_profiles).toEqual({ L: right, R: right });
    write("scan_synced", false);
    write("scan_profiles", { ...state.scan_profiles, R: { ...right, scan_phase: 2 } });
    write("scan_synced", true);
    expect(state.scan_profiles).toEqual({ L: right, R: right });
  });

  it("take no more than the slower armed camera, until the next visit", () => {
    const { state, telemetry, settings, scan } = make();
    settings.limitRate("L", 20);
    expect(telemetry.scan_max_hz).toEqual({ L: 20, R: null });
    settings.limitRate("R", 200);
    scan({ L: { scan_hz: 90 } });
    expect(state.scan_profiles.R.scan_hz).toBeLessThanOrEqual(40);
    settings.enter(visit());
    scan({ L: { scan_hz: 90 } });
    expect(state.scan_profiles.R.scan_hz).toBe(90);
  });

  it("read a decoder's algorithm and the checker sets, anything else as the default", () => {
    expect(readAlgorithms({ L: "original", R: "invalid" })).toEqual({ L: "original", R: "adaptive" });
    expect(readCheckerCapture({ L: { armed: false, count: 2 }, R: { armed: "yes", count: 0 } }))
      .toEqual({ L: { armed: false, count: 2 }, R: { armed: true, count: 16 } });
  });

  it("copy one eye's whole display to the other when linked, apart from the scan's link", async () => {
    const { state, settings, saved } = make();
    settings.editDisplay("R", { output_invert: true, preview_gain: 7.5, scan_gains: { sawtooth: 11 } } as any, by, false);
    expect([state.display_profiles.L.output_invert, state.display_profiles.R.output_invert, state.scan_synced]).toEqual([false, true, true]);
    const right = structuredClone(state.display_profiles.R);
    settings.editDisplay("R", {}, by, true);
    expect(state.display_profiles).toEqual({ L: right, R: right });
    expect((await saved()).display_profiles).toEqual({ L: right, R: right });
  });

  it("take a direct write of the displays as an edit: saved, and named by what it changed", async () => {
    const { state, settings, saved } = make(), { L, R } = state.display_profiles;
    state.display_profiles = { L: { ...L, preview_gain: 6 }, R };
    expect(settings.editDisplays(state.display_profiles, by)).toEqual({ rectifyChanged: false, gainsChanged: true });
    expect((await saved()).display_profiles).toEqual(state.display_profiles);
    expect(settings.editDisplays(state.display_profiles, by)).toEqual({ rectifyChanged: false, gainsChanged: false });
  });

  it.each([
    ["the left eye alone", { L: 6 }, 6], ["the right eye alone", { R: 7 }, 7], ["both", { L: 6, R: 7 }, 6],
  ])("linked, a direct write of the displays that changes %s reaches both", (_what, gains: { L?: number; R?: number }, taken) => {
    const { state, settings } = make(), { L, R } = state.display_profiles;
    state.display_profiles = { L: { ...L, preview_gain: gains.L ?? null }, R: { ...R, preview_gain: gains.R ?? null } };
    settings.editDisplays(state.display_profiles, by);
    expect([state.display_profiles.L.preview_gain, state.display_profiles.R.preview_gain]).toEqual([taken, taken]);
  });

  it("name what a display edit changed", () => {
    const { state, settings } = make();
    const { rectify } = state.display_profiles.L;
    expect(settings.editDisplay("L", { rectify: !rectify }, by)).toEqual({ rectifyChanged: true, gainsChanged: false });
    expect(settings.editDisplay("L", { preview_gain: 3 }, by)).toEqual({ rectifyChanged: false, gainsChanged: true });
    expect(settings.editDisplay("L", { preview_gain: 3 }, by)).toEqual({ rectifyChanged: false, gainsChanged: false });
  });
});
