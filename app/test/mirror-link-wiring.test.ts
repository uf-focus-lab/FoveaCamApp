// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The order in which views, decoders and the lock leave a pipe, and take the next one.

import { describe, expect, it, vi } from "vitest";
import type { Eye } from "@lib/eyes";

const calls: string[] = [];
vi.mock("core/Aravis", () => ({ pushHomography: (pipe: string) => void calls.push(`warp ${pipe}`) }));
import { mirrorLink } from "@modules/mirror-link/contract";
import { createWiring, wantedScanPipe, type WiringDeps } from "@modules/mirror-link/wiring";

type Flown = NonNullable<ReturnType<WiringDeps["flown"]>>;
const eye = (scan_mode: string, periodUs = 20_000) => ({
  plan: { profile: { scan_mode, alternating: true, zigzag_ambient: false } },
  applied: { periodUs, windows: [{ tOffsetUs: 0, pulseUs: 500 }], batches: [0] },
}) as unknown as Flown[Eye];

/** L's decoder reads; the graph answers with the pipes it was given. */
function make({ decoding = true, calibrated = true } = {}) {
  calls.length = 0;
  const state = structuredClone(mirrorLink.state) as any;
  for (const side of ["L", "R"]) state.display_profiles[side].rectify = false;
  const aim = { x: 0 };
  let flown: Flown | null = null, attaching = true, refuse = false, built = decoding;
  const wiring = createWiring({
    s: { state, setState: (key: string, value: Record<Eye, string | null>) => void calls.push(`${key} ${value.L} ${value.R}`) } as any,
    triple: () => ({
      undistort: calibrated ? {} : null, leases: { L: { camera: { serial: "l" } }, R: { camera: { serial: "r" } } },
      conv: { A2H: { L: ({ x }: { x: number }) => [x], R: ({ x }: { x: number }) => [x] } },
    }) as any,
    standingAngles: () => ({ l: { x: aim.x, y: 0 }, r: { x: aim.x, y: 0 } }),
    declare() {
      if (refuse) throw new Error("no such node");
      calls.push(`graph ${[...Object.values(wiring.scanPipes).map(p => p!.pipeId), ...wiring.rectified, ...wiring.readers.keys()].join(" ")}`.trim());
      return { "camera/l/convert": { epoch: 3 } };
    },
    inputOf: () => ({}) as any,
    linkExposures: side => { calls.push(`link ${side}`); return () => void calls.push(`unlink ${side}`); },
    flown: () => flown,
    decoders: () => ({
      get built() { return built; }, decoderNodes: {}, decoderEnabled: () => decoding,
      disposeDecoderEye: side => void calls.push(`decoder ${side} off`),
      buildRingNode() { built = true; calls.push("decoders on"); },
      disposeRingNode() { built = false; calls.push("decoders off"); },
    }),
    lock: { stop: side => void calls.push(`lock ${side} off`), sync: () => void calls.push("lock on") },
    attaching: () => attaching,
  });
  return {
    wiring, state, aim,
    fly: (L: Flown[Eye] | null, R = L) => { flown = L && { L, R: R! }; },
    leave: () => { attaching = false; },
    refuse: () => { refuse = true; },
    took(what: () => unknown) { calls.length = 0; what(); return [...calls]; },
  };
}
const L1 = "camera/l/convert/alternating/1", L2 = "camera/l/convert/alternating/2";

describe("the wiring of a scan's pipes", () => {
  it("shows a pipe once it exists and is fed, then puts the readers on it", () => {
    const { wiring, fly, took } = make();
    fly(eye("sawtooth"), eye("ellipse"));
    expect(took(wiring.syncScanPipes)).toEqual([
      `graph ${L1}`, "link L", `scanPipes ${L1} null`, "decoders on", "lock L off", "lock on",
    ]);
    expect(took(wiring.syncScanPipes)).toEqual([]);
  });

  it("replaces a pipe for a new pattern, the old one's records ended first", () => {
    const { wiring, fly, took } = make();
    fly(eye("sawtooth"), eye("ellipse"));
    wiring.syncScanPipes();
    fly(eye("sawtooth", 25_000), eye("ellipse"));
    expect(took(wiring.syncScanPipes)).toEqual([
      "unlink L", "graph", `graph ${L2}`, "link L", `scanPipes ${L2} null`, "decoders on", "lock L off", "lock on",
    ]);
  });

  it("takes every consumer off before the pipe goes, and puts none back once the visit closes", () => {
    const off = ["lock L off", "lock R off", "scanPipes null null", "decoders off", "unlink L", "graph"];
    for (const closes of [false, true]) {
      const { wiring, fly, leave, took } = make();
      fly(eye("sawtooth"), eye("ellipse"));
      wiring.syncScanPipes();
      if (closes) leave();
      expect(took(wiring.retireScanPipes)).toEqual(closes ? off : [...off, "decoders on"]);
    }
  });

  it("holds no pipe the graph refused", () => {
    const { wiring, fly, refuse } = make({ decoding: false });
    fly(eye("sawtooth"));
    refuse();
    expect(() => wiring.syncScanPipes()).toThrow("no such node");
    expect(wiring.scanPipes).toEqual({});
  });
});

it("a decoder reads the fovea's own pipe; the original algorithm the subtracted exposures while they exist", () => {
  const { wiring, state, fly } = make();
  const triple = { leases: { L: { camera: { serial: "l" } } } } as any;
  const reads = () => (["pixels", "checker"] as const).map(kind => wiring.decoderSource(triple, "L", kind));
  state.decoder_eyes.L.algorithm = "original";
  expect(reads()).toEqual(["camera/l/convert", "camera/l/convert"]);
  fly(eye("sawtooth"), eye("ellipse"));
  wiring.syncScanPipes();
  expect(reads()).toEqual([L1, "camera/l/convert"]);
  state.decoder_eyes.L.algorithm = "adaptive";
  expect(reads()[0]).toBe("camera/l/convert");
});

describe("rectification", () => {
  it("swaps the views' pipe with no reader on it, and only while it may", () => {
    const { wiring, state, aim, took } = make();
    state.display_profiles.L.rectify = true;
    expect(took(wiring.syncRectify)).toEqual([]);
    wiring.open();
    expect(took(wiring.syncRectify)).toEqual([
      "decoders off", "rectifyPipes null null", "graph", "graph L", "warp camera/l/undistort",
      "rectifyPipes camera/l/undistort null", "decoders on",
    ]);
    expect(took(wiring.pushNominalH)).toEqual([]);
    aim.x = .1;
    expect(took(wiring.pushNominalH)).toEqual(["warp camera/l/undistort"]);
    state.display_profiles.L.rectify = false;
    expect(took(wiring.syncRectify)).toEqual([
      "decoders off", "rectifyPipes null null", "graph", "graph", "rectifyPipes null null", "decoders on",
    ]);
  });

  it("is none without a wide calibration", () => {
    const { wiring, state, took } = make({ calibrated: false });
    state.display_profiles.L.rectify = true;
    wiring.open();
    expect(took(wiring.syncRectify)).toEqual([]);
  });

  it("refused, leaves the eye on its raw pipe", () => {
    const { wiring, state, refuse } = make();
    state.display_profiles.L.rectify = true;
    wiring.open();
    refuse();
    wiring.syncRectify();
    expect([...wiring.rectified]).toEqual([]);
  });

  it("cleared, no view is left on a rectified pipe", () => {
    const { wiring, state, took } = make();
    state.display_profiles.L.rectify = true;
    wiring.open();
    wiring.syncRectify();
    expect(took(wiring.clearRectify)).toEqual(["rectifyPipes null null"]);
    expect([...wiring.rectified]).toEqual([]);
  });
});

describe("a reader", () => {
  it("holds its pipe until closed, and not at all when the graph has no such pipe", () => {
    const { wiring, took } = make();
    const read = (pipe: string) => wiring.openReader("snake/L", { kind: "snake-phase", eye: "L", pipe }, () => {});
    expect(took(() => expect(read("camera/l/convert").epoch).toBe(3))).toEqual(["graph snake/L"]);
    expect(took(() => { wiring.closeReader("snake/L"); wiring.closeReader("snake/L"); })).toEqual(["graph"]);
    expect(() => read("camera/x/convert")).toThrow();
    expect(wiring.readers.size).toBe(0);
  });
});

describe("the hold on the scanned cameras", () => {
  const restore = async () => void calls.push("restore");

  it("is taken once, before a camera is armed, and let go once they are restored", async () => {
    const { wiring } = make({ decoding: false });
    await wiring.releaseCameras(restore);
    expect(calls).toEqual(["restore"]);
    calls.length = 0;
    wiring.holdCameras();
    calls.push("arm");
    wiring.holdCameras();
    await wiring.releaseCameras(restore);
    expect(calls).toEqual(["graph", "arm", "restore", "graph"]);
    expect(wiring.acquiring).toBe(false);
  });

  it("stays through a pattern change and the end of the scan's pipes", () => {
    const { wiring, fly } = make({ decoding: false });
    wiring.holdCameras();
    fly(eye("sawtooth"));
    wiring.syncScanPipes();
    fly(eye("ellipse"));
    wiring.syncScanPipes();
    wiring.retireScanPipes();
    expect(wiring.acquiring).toBe(true);
  });

  it("is let go after the cameras are restored, also when leaving the scan throws", async () => {
    const { wiring } = make();
    wiring.holdCameras();
    calls.length = 0;
    const leave = () => { calls.push("aim"); throw new Error("Range"); };
    await expect(wiring.releaseCameras(restore, leave)).rejects.toThrow("Range");
    expect(calls).toEqual(["aim", "restore", "graph"]);
    expect(wiring.acquiring).toBe(false);
  });

  it("is let go after a restore that failed", async () => {
    const { wiring } = make();
    wiring.holdCameras();
    await expect(wiring.releaseCameras(() => Promise.reject(new Error("lost")))).rejects.toThrow("lost");
    expect(wiring.acquiring).toBe(false);
  });

  it("is not held when the graph refuses it", () => {
    const { wiring, refuse } = make();
    refuse();
    expect(() => wiring.holdCameras()).toThrow("no such node");
    expect(wiring.acquiring).toBe(false);
  });
});

describe("the pipe a scan asks for", () => {
  it("is one for an alternating Sawtooth and for a Snake of several windows; each window's gap reaches the next", () => {
    expect(wantedScanPipe(eye("ellipse"))).toBeNull();
    expect(wantedScanPipe(eye("zigzag"))).toBeNull();
    expect(wantedScanPipe(eye("sawtooth"))?.node).toEqual({ kind: "alternating", params: { periodNs: 20_000_000n } });
    const snake = eye("zigzag");
    snake.applied.windows = [{ tOffsetUs: 0, pulseUs: 500 }, { tOffsetUs: 12_000, pulseUs: 400 }] as typeof snake.applied.windows;
    expect(wantedScanPipe(snake)?.node).toMatchObject({ kind: "raster-stack", params: { intervalsNs: [12_000_000n, 8_000_000n], pulseWidthsUs: [500, 400] } });
  });
});
