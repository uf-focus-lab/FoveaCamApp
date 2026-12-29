// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Each eye's decoder worker: when it is built, what it is told, and whose results count.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Eye } from "@lib/eyes";

type Worker = { eye: Eye; meter: string; params: any; ended: boolean; answer(values: object): void };
const { workers, fails } = vi.hoisted(() => ({ workers: [] as Worker[], fails: { eye: null as string | null } }));
vi.mock("@orchestrator/vision-worker-host", () => ({
  createVisionWorker({ pipes: [pipe], params, meterName }: any, onResult: (result: object) => void) {
    if (fails.eye === pipe.role) throw new Error("no worker");
    const worker: Worker = { eye: pipe.role, meter: meterName, params, ended: false, answer: values => onResult({ kind: "result", frames: [], values }) };
    workers.push(worker);
    return { sendParams: (next: object) => { worker.params = next; }, terminate: () => { worker.ended = true; } };
  },
}));
import { DEFAULT_SCAN_PROFILE, mirrorLink, type DecoderEyeOptions } from "@modules/mirror-link/contract";
import { createDecoders, type DecoderDeps } from "@modules/mirror-link/decoders";
import { eyeScanPlan } from "@modules/mirror-link/scan-program";

beforeEach(() => { workers.length = 0; fails.eye = null; });

const PERIOD_US = 40_000;

/** Both eyes' decoders on, over a running scan of `scan_mode`. */
function make(scan_mode: "ellipse" | "sawtooth" | "zigzag" = "ellipse", options: Partial<DecoderEyeOptions> = {}) {
  const state = structuredClone(mirrorLink.state) as any;
  for (const side of ["L", "R"]) Object.assign(state.decoder_eyes[side], { enabled: true, ...options });
  const telemetry: any = {}, open = new Map<string, () => void>(), closed: string[] = [], alternating = { L: false, R: false };
  const eye = () => ({ plan: eyeScanPlan({ ...DEFAULT_SCAN_PROFILE, scan_mode }), revision: 1, center: { x: 0, y: 0 }, applied: { periodUs: PERIOD_US } });
  const run = { eyes: { L: eye(), R: eye() } };
  const decoders = createDecoders({
    s: { state, telemetry: (patch: object) => void Object.assign(telemetry, patch) },
    openReader: (id: string, { eye }: { eye: Eye }, moved: () => void) => { open.set(id, moved); return { input: { role: eye }, epoch: 1 }; },
    closeReader: (id: string) => { open.delete(id); closed.push(id.slice(-1)); },
    checkerCollections: { cancel() {} },
    triple: () => ({}), run: () => run, scanActive: () => true, scanReadout: () => null,
    alternating: (side: Eye) => alternating[side], isRectified: () => false,
    source: (_t: unknown, side: Eye, kind: string) => `${side}/${kind}`,
  } as unknown as DecoderDeps);
  const live = (side: Eye) => workers.find(worker => worker.eye === side && !worker.ended)!;
  return {
    decoders, state, telemetry, run, open, closed, alternating, live,
    /** What the eye's worker was last told for its own eye. */
    told: (side: Eye) => live(side).params.roles[side],
    set(side: Eye, options: Partial<DecoderEyeOptions>) {
      state.decoder_eyes = { ...state.decoder_eyes, [side]: { ...state.decoder_eyes[side], ...options } };
      decoders.syncDecoderNode();
    },
    /** A read of the eye's picture, of the settings its worker has now. */
    read: (side: Eye, value: object, { scanMode, profileRevision } = live(side).params.roles[side]) =>
      ({ circle: null, ...value, source: { role: side, seq: 1, width: 80, height: 60, scanMode, profileRevision } }),
  };
}

describe("the workers", () => {
  it("are one per eye; an eye off and on again leaves the other's worker and generation", () => {
    const { decoders, set, live, told, open } = make();
    decoders.syncDecoderNode();
    expect(workers.map(worker => worker.meter)).toEqual(["win/mirror-link/chip-decoder/L", "win/mirror-link/chip-decoder/R"]);
    const peer = live("R"), { profileRevision } = told("R");
    set("L", { enabled: false });
    expect([...open.keys()]).toEqual(["win/mirror-link/chip-decoder/R"]);
    set("L", { enabled: true });
    expect([open.size, workers.length, live("R") === peer, told("R").profileRevision]).toEqual([2, 3, true, profileRevision]);
    decoders.disposeRingNode();
    expect([open.size, workers.every(worker => worker.ended), decoders.built]).toEqual([0, true, false]);
  });

  it("go when the second eye's cannot be built, but not one that ran before", () => {
    const both = make();
    fails.eye = "R";
    expect(both.decoders.buildRingNode).toThrow("no worker");
    expect([both.open.size, both.closed, both.decoders.built, both.live("L")]).toEqual([0, ["R", "L"], false, undefined]);

    const { decoders, state, open, live } = make();
    state.decoder_eyes.R.enabled = false;
    decoders.buildRingNode();
    state.decoder_eyes.R.enabled = true;
    expect(decoders.buildRingNode).toThrow("no worker");
    expect([open.size, live("L").ended]).toEqual([1, false]);
  });

  it("are built again on a pipe whose node was replaced", () => {
    const { decoders, open, live } = make();
    decoders.syncDecoderNode();
    const [left, right] = [live("L"), live("R")];
    open.get(left.meter)!();
    expect([left.ended, live("L") !== left, live("R") === right]).toEqual([true, true, true]);
  });
});

describe("what a worker is told", () => {
  it("names packets only for an orbit shown as segments", () => {
    const { decoders, set, told } = make("ellipse", { view: "binary" });
    decoders.syncDecoderNode();
    set("L", { view: "segments" });
    expect([told("L").packetPlugin, told("R").packetPlugin]).toEqual(["mirror-link", undefined]);
    set("L", { view: "polar" });
    expect(told("L").packetPlugin).toBeUndefined();
    const linear = make("sawtooth", { view: "segments" });
    linear.decoders.syncDecoderNode();
    expect(linear.told("L").packetPlugin).toBeUndefined();
  });

  it("gives the adaptive algorithm the period of alternating exposures; the original one reads their difference", () => {
    const { decoders, alternating, set, told } = make("sawtooth");
    decoders.syncDecoderNode();
    expect(told("L").alternatingPeriodNs).toBeUndefined();
    alternating.L = true;
    set("L", { algorithm: "adaptive" });
    expect(told("L")).toMatchObject({ algorithm: "adaptive", alternating: true, alternatingPeriodNs: PERIOD_US * 1000 });
    set("L", { algorithm: "original" });
    expect([told("L").algorithm, told("L").alternatingPeriodNs]).toEqual(["original", undefined]);
  });

  it("is off for a Snake, whose readout says why", () => {
    const { decoders, told, telemetry } = make("zigzag");
    decoders.syncDecoderNode();
    expect(told("L").enabled).toBe(false);
    expect(telemetry.ring.L.grid.reason).toContain("Zigzag");
  });
});

describe("a result", () => {
  it("counts only from the eye's own worker", () => {
    const { decoders, live, read, telemetry } = make();
    decoders.syncDecoderNode();
    live("L").answer({ L: read("L", { ok: false }), R: read("R", { ok: false }) });
    expect([telemetry.ring.L.source.role, telemetry.ring.R]).toEqual(["L", null]);
    live("R").answer({ R: read("R", { ok: false }) });
    expect(telemetry.ring.R.source.role).toBe("R");
  });

  it("of the settings before a change is dropped, with what they had read", () => {
    const { decoders, set, live, told, read, telemetry } = make("sawtooth", { algorithm: "original" });
    decoders.syncDecoderNode();
    const peer = told("R").profileRevision, old = read("L", { ok: true, text: "Hello" });
    live("L").answer({ L: old });
    expect(telemetry.ring.L.text).toBe("Hello");
    set("L", { algorithm: "adaptive" });
    live("L").answer({ L: old });
    expect([telemetry.ring.L, told("R").profileRevision]).toEqual([null, peer]);
  });

  it("that failed carries the last good read", () => {
    const { decoders, live, read, telemetry } = make();
    decoders.syncDecoderNode();
    live("L").answer({ L: read("L", { ok: true, text: "Hello", hex: "48" }) });
    for (let i = 0; i < 2; i++) {
      live("L").answer({ L: read("L", { ok: false }) });
      expect(telemetry.ring.L).toMatchObject({ ok: false, last: { text: "Hello", hex: "48" } });
    }
  });

  it("of a checker decoder counts only for the scan it was asked in", () => {
    const { decoders, run, live, told, telemetry } = make("sawtooth", { kind: "checker" });
    decoders.syncDecoderNode();
    const answer = (contextId: string) => live("L").answer({ L: { ok: true, cells: [], source: { contextId } } });
    const { contextId } = told("L");
    answer(contextId);
    expect(telemetry.checker.L.ok).toBe(true);
    run.eyes.L.revision++;
    decoders.pushRingEnabled();
    expect([told("L").contextId === contextId, telemetry.checker.L]).toEqual([false, null]);
    answer(contextId);
    expect(telemetry.checker.L).toBeNull();
  });
});
