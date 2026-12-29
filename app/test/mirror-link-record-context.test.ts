// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What a capture, a checker set and a frozen frame say of their scan, and from when a frame counts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const clock = vi.hoisted(() => ({ ns: 0n }));
vi.mock("@orchestrator/time-align", async original => ({ ...await original<object>(), hostNowNs: () => clock.ns }));
vi.mock("@orchestrator/motion-node", () => ({ motionNode: () => ({ probe: () => null, laps: "host" }) }));
vi.mock("@orchestrator/graph", async original => ({ ...await original<object>(), declaredOutput: () => ({ pixelFormat: "RGBA8" }) }));
import { DEFAULT_SCAN_PROFILE, mirrorLink } from "@modules/mirror-link/contract";
import { createRecordContext, type RecordContextDeps } from "@modules/mirror-link/record-context";
import { eyeScanPlan, nominalScan } from "@modules/mirror-link/scan-program";

beforeEach(() => { clock.ns = 1_000_000_000n; });

const PERIOD_US = 20_000, PULSE_US = 3000, CAMERA_US = 7000, MARGIN_NS = 500_000n;
const us = (value: number) => BigInt(value * 1000);

/** A Sawtooth over both eyes, the left one's checker decoder reading; `is` holds what may change. */
function make({ exposure_mode = "TriggerWidth" } = {}) {
  const state = structuredClone(mirrorLink.state) as any;
  const plan = eyeScanPlan({ ...DEFAULT_SCAN_PROFILE, scan_mode: "sawtooth", scan_hz: 1e6 / PERIOD_US });
  const eye = () => ({
    plan, revision: 1, center: { x: 0, y: 0 }, referenceNs: 0n, anchorNs: 40n, settledAtNs: 0n,
    applied: { ...nominalScan(plan), periodUs: PERIOD_US, windows: [{ tOffsetUs: 0, pulseUs: PULSE_US }] },
    timing: { exposure_mode, exposure_us: 5000, frame_rate: 50 },
  });
  const run = { id: 3, eyes: { L: eye(), R: eye() } };
  const camera = (serial: string) => ({ camera: { serial, exposure: CAMERA_US, gain: 4, gain_auto: "Off", pixel_format: "BayerRG12p", getFeatureInt: () => 64 } });
  const triple = {
    configPath: "/rig", leases: { L: camera("l"), R: camera("r"), C: camera("c") }, magnification: { L: 2, R: 2 },
    conv: { A2H: { L: () => [1, 2], R: () => [1, 2] } },
    undistort: { calibration: null, sensor_size: 1, focal: 2, center: 3, fov: 4 },
  };
  const is = { scanning: true, signature: "1" };
  const captured: string[] = [];
  const checker = { L: null as any, R: null as any };
  const at = { x: 0, y: 0 }, both = { l: at, r: at };
  let inspections = 0;
  const context = createRecordContext({
    s: { state },
    pose: { centerAngles: () => both, standingAngles: () => both, standingVolts: () => both, heldDof: () => ({}), eyeTrim: { L: at, R: at }, targetAngle: at },
    decoders: {
      decoderNodes: { L: { kind: "checker", pipeId: "camera/l/convert", pipeEpoch: 2, worker: {
        captureCheckerFrame: async (_side: string, _context: string, seq: string) => { captured.push(seq); return { seq }; },
      } } },
      checker, checkerContext: { L: { id: "L-1", signature: "1" } }, ring: { L: null, R: null },
      checkerActive: () => is.scanning, checkerSignature: () => is.signature, linearDecoderAxes: () => undefined,
      nextInspectionId: () => ++inspections,
    },
    settings: { scanMode: () => "sawtooth", patternParams: () => ({ axis: 0, amp: 1, ratio: 1 }) },
    triple: () => triple, run: () => is.scanning ? run : null, scanActive: () => is.scanning, scanAllowed: () => true,
    readouts: () => ({ scan: null, eyes: { L: null, R: null } }), lock: () => ({ offsetNs: 0, feedback: null }), lastRecord: () => undefined,
    intrinsic: () => null, isRectified: () => false, warp: () => undefined, gainFor: () => 5, vergenceStanding: () => ({ verge: 0, shift: 0 }),
  } as unknown as RecordContextDeps);
  return { context, state, run, is, checker, captured };
}

describe("a shot", () => {
  it("counts frames whose exposure starts after now, on the program the eye then flies", () => {
    const { context, run, is } = make(), { L } = run.eyes;
    const from = () => context.captureSnapshot(false, false).notBeforeNs!;
    const free = clock.ns + us(CAMERA_US) + MARGIN_NS, flown = clock.ns + us(PULSE_US) + MARGIN_NS;
    expect(from()).toEqual({ left: flown, right: flown, center: free });
    L.settledAtNs = clock.ns + 9n;
    expect(from()).toEqual({ left: flown + 9n, right: flown, center: free });
    is.scanning = false;
    expect(from()).toEqual({ left: free, right: free, center: free });
  });

  it("states the scan of each eye, and the wide lens only for a new shot", () => {
    const { context } = make();
    const { meta } = context.captureSnapshot(true, false) as any;
    expect(meta.left.mirror_link.scan_programs.L).toMatchObject({ run_id: 3, revision: 1, phase_anchor_ns: "40", profile: { scan_mode: "sawtooth" } });
    expect(meta.wide).toMatchObject({ focal: 2, fov: 4 });
    expect(context.captureSnapshot(false, true).meta.wide).toBeUndefined();
  });
});

describe("a checker set", () => {
  const read = (seq: string, stampNs: bigint) => ({ ok: true, cells: [], source: { seqExact: seq, deviceTimestampExact: String(stampNs) } });

  it("is taken only where it is armed and the decoder reads", () => {
    const { context, state, is } = make();
    expect(context.checkerCollectionSource("L")).toMatchObject({ side: "L", count: 16, unavailable: "No detected checker cells at capture time" });
    expect(context.checkerCollectionSource("R")).toBeNull();
    state.checker_capture.L.armed = false;
    expect(context.checkerCollectionSource("L")).toBeNull();
    state.checker_capture.L.armed = true;
    is.scanning = false;
    expect(context.checkerCollectionSource("L")).toBeNull();
  });

  it("takes each frame once, and none that began within a period of the call", async () => {
    const { context, checker, captured } = make();
    checker.L = read("7", 0n);
    const source = context.checkerCollectionSource("L")!;
    const earliest = clock.ns + us(PULSE_US) + MARGIN_NS + us(PERIOD_US);
    expect([source.unavailable, source.afterSeq]).toEqual([undefined, "7"]);
    for (const [seq, stamp] of [["7", earliest], ["8", earliest - 1n], ["9", earliest], ["9", earliest], ["10", earliest]] as const) {
      checker.L = read(seq, stamp);
      await source.sample();
    }
    expect(captured).toEqual(["9", "10"]);
  });

  it("ends with the settings, the scan or the context it began in", () => {
    for (const change of [
      ({ state }: ReturnType<typeof make>) => { state.scan_profiles.L.scan_hz++; },
      ({ run }: ReturnType<typeof make>) => { run.eyes.L.revision++; },
      ({ is }: ReturnType<typeof make>) => { is.signature = "2"; },
    ]) {
      const made = make(), source = made.context.checkerCollectionSource("L")!;
      expect(source.current()).toBe(true);
      change(made);
      expect(source.current()).toBe(false);
    }
  });

  it("states how its frames were exposed", () => {
    const exposure = (exposure_mode: string) => (make({ exposure_mode }).context.checkerCollectionSource("L")!.metadata as any).image.exposure;
    expect(exposure("TriggerWidth")).toMatchObject({ mode: "TriggerWidth", timed_duration_us: null, trigger_widths_us: [PULSE_US] });
    expect(exposure("Timed")).toMatchObject({ mode: "Timed", timed_duration_us: 5000, trigger_widths_us: null });
    const { image, scan, calibration } = make().context.checkerCollectionSource("L")!.metadata as any;
    expect(image).toMatchObject({ source: "checker-decoder-input", pipe: "camera/l/convert", pixel_format: "RGBA8", requested_gain_db: 5 });
    expect([scan.shape.kind, scan.exact_trigger_join, calibration.nominal_raw_to_rectified]).toEqual(["raster", false, [1, 2]]);
  });
});

describe("a frozen frame", () => {
  const request = (over: object = {}, frame: object = {}) => ({
    kind: "checker", previewInverted: true, cells: [{ row: 1, column: 2 }], selectedCell: { row: 1, column: 2 },
    decoderSource: { seqExact: "100" }, decoderReadout: { ok: true }, ...over,
    frame: {
      data: Uint8Array.of(27, 34, 56, 255).buffer, shape: [1, 1], channels: 4, dtype: "U8", pixelFormat: "RGBA8",
      meta: { frame: { seq: 103, deviceTimestamp: "9007199254741097", systemTimestamp: "18014398509482179" } }, ...frame,
    },
  }) as any;

  it("keeps its pixels, its stamps to the last digit, the decode and the scan it was frozen in", () => {
    const { context } = make();
    const frozen = context.freezeInspection("L", request());
    expect(frozen).toMatchObject({
      id: 1, kind: "checker", previewInverted: true, decoderSource: { seqExact: "100" }, selectedCell: { row: 1, column: 2 },
      pixels: Uint8Array.of(27, 34, 56, 255),
      source: { width: 1, height: 1, seq: 103, deviceTimestampExact: "9007199254741097", systemTimestampExact: "18014398509482179" },
      scan: { state: { scan_mode: "sawtooth" }, timed: false, provenance: { scope: "applied-at-freeze", exact_frame_match: false, run_id: 3 } },
      metadata: { app: "mirror-link", side: "L", decoder_pipe: { id: "camera/l/convert", epoch: 2 }, camera: { serial: "l", actual_gain_db: 4 } },
    });
    expect((frozen.metadata as any).settings).not.toHaveProperty("ring");
    expect(context.freezeInspection("R", request()).id).toBe(2);
  });

  it("states no scan while none runs, and selects no cell it does not have", () => {
    const { context, is } = make();
    is.scanning = false;
    expect(context.freezeInspection("L", request({ selectedCell: { row: 9, column: 9 } }))).toMatchObject({ scan: null, selectedCell: null });
  });

  it.each([{ shape: [2, 1] }, { shape: [0, 1] }, { dtype: "U16" }, { channels: 3 }, { data: null }])("is refused when its picture is not whole: %o", frame => {
    expect(() => make().context.freezeInspection("L", request({}, frame))).toThrow("Decoder frame is unavailable");
  });
});
