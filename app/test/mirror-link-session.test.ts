// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MirrorLink session over fake seams (spec docs/spec/application/mirror-link.md
// §scan-patterns, §lifecycle, §actuation, §exposure-windows):
//   - idle aiming and scan programs through a fake motion lease,
//   - start refuses without a controller (and touches no camera),
//   - camera programming + restore around a run,
//   - live geometry → throttled replans without a stop,
//   - planner refusals keep the previous program,
//   - scan pipes, the ring reader re-binding, decoders and capture,
//   - telemetry shapes + the once-per-run warnings.
// Named exception to "small units": it stays until MirrorLink is split. Units to come then: startScanNow (refusal order, cancelling, unwinding),
// updateScanNow (eyes, plan, replay, windows, re-arming, revision), validateTiming, exposeEye, and the vergence deadline as a timer object.
// The session runs over a real Channel pair (fake-endpoint); every native /
// hardware seam is mocked (the calibrate-intrinsic-session pattern).

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { inflateSync } from "node:zlib";
import type { CheckerCapture, CheckerReadout } from "@lib/checker-decoder";
import type { Caller } from "@lib/connector/types";
import type { DecoderInspection, DecoderInspectionRequest } from "@lib/decoder-inspection";
import { snapshotPreviewFrame, type PreviewCaptureFrame } from "@lib/capture-preview";
import { pipeReadFrameFields } from "@lib/orchestrator/shm-messages";
import type { CaptureAttachment } from "@orchestrator/capture-helper";
import { fakeConnectors } from "./helpers/fake-connectors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { Channel, topic } from "@lib/orchestrator/protocol";
import type { Point2d } from "core/Geometry";
import { createEndpointPair, flush } from "./fake-endpoint";
import { createDecoderEyeMerger } from "../lib/decoder-transport";

// --- controllable seams (hoisted for the vi.mock factories) -----------------

type Program = { shape: Record<string, any>; center?: { angles: Point2d }; fastest?: { periodUs: number } };
type ScanPhase = { phaseAnchorNs: bigint; carryPhase?: { fromUs: number; toUs: number } };
type ScanCall = { eye: string; program: Program } & ScanPhase;
type ExposeCall = { id: number; cameras: string[]; pulseUs: number; atNs: bigint; everyUs: number; slot?: number; program?: number };

/** The fake planner's minimum-time turns. */
const TURN_US = 1000, BACK_US = 3000;
/** What the fake planner draws: a ring sweeps its whole orbit; fastest rows fill the period between fixed turns. */
const LEFT = { reach: .9, toleranceD: 60, residualD: 55, residualRad: 4e-4, limitUse: { acceleration: .9, slew: .7, voltage: .4 } };
function fakeTiming(program: Program) {
  const shape = program.shape;
  if (shape.kind === "ring")
    return { periodUs: shape.periodUs, rows: 0, rowUs: shape.periodUs, turnUs: 0, backUs: 0,
      sweeps: [{ startUs: 0, lengthUs: shape.periodUs }], validFraction: 1, fastest: false, ...LEFT };
  const rows = shape.rows as number;
  const periodUs = program.fastest?.periodUs ?? rows * (shape.rowUs + shape.blankUs) + shape.flybackUs;
  const turnUs = program.fastest ? TURN_US : shape.blankUs;
  const rowUs = program.fastest ? Math.floor((periodUs - (rows - 1) * TURN_US - BACK_US) / rows) : shape.rowUs;
  return { periodUs, rows, rowUs, turnUs, backUs: periodUs - rows * rowUs - (rows - 1) * turnUs,
    sweeps: Array.from({ length: rows }, (_, k) => ({ startUs: k * (rowUs + turnUs), lengthUs: rowUs })),
    validFraction: rows * rowUs / periodUs, fastest: !!program.fastest, ...LEFT };
}

const ctl = vi.hoisted(() => ({
  preferences: {} as Record<string, unknown>,
  settings: null as null | import("@orchestrator/recording-service").SettingsSource,
  saves: 0,
  intrinsicFov: {} as Record<string, number>,
  controller: null as null | { connected: boolean; serialNumber?: string },
  /** Every lease call, in order: follow / scan / expose / release. */
  motion: {
    follows: [] as Array<{ eye: string; target: Record<string, any> }>,
    refuseFollow: false,
    scans: [] as ScanCall[],
    exposes: [] as ExposeCall[],
    cancelled: [] as number[],
    calibrations: 0,
    links: [] as Array<{ camera: string; sink: string; unlinked: boolean }>,
    /** Holds the planner's search; null finds at once. */
    searching: null as Promise<void> | null,
    playing: null as Promise<void> | null,
    /** The amplitude flown, of the one asked; null keeps the fake planner's. */
    reach: null as number | null,
    /** A planner refusal code for the next scan calls (thrown synchronously). */
    refuse: null as null | ((call: ScanCall) => string | null),
    /** The period the planner flies a `fastest` call at, when not the one asked. */
    flies: null as null | ((call: ScanCall) => number | null),
    readouts: [] as unknown[],
    /** What feeds each planner track, and where it stood last. */
    tracks: {} as Record<number, { source?: string; pose?: Record<string, any> }>,
    /** What each lane was told last. */
    lanes: {} as Record<string, unknown>,
    exposureCbs: [] as Array<(r: any) => void>,
    faultCbs: [] as Array<(f: any) => void>,
    acquired: 0,
    released: 0,
    nextRequest: 1,
  },
  saveShot: null as null | ((path: string, options: any, shot: any) => Promise<unknown>),
  captureSnapshot: null as null | ((reset: boolean, indexed: boolean) => any),
  /** Ordered teardown-relevant events. */
  events: [] as string[],
  /** Cameras held without a view, armed and restored, in order. */
  cameras: [] as string[],
  triggerOn: [] as string[],
  triggerOff: [] as string[],
  reports: [] as string[],
  /** Node ids in the order they started and ended. */
  started: [] as string[],
  ended: [] as string[],
  /** Runs right before an applied description ends nodes. */
  ending: null as null | ((ids: string[]) => void),
  /** Makes the next applied description fail. */
  graphError: null as Error | null,
  /** Shows a node's taps a result. */
  emit: null as null | ((id: string, result: unknown) => void),
  /** The newest params of every node. */
  params: {} as Record<string, unknown>,
  /** A node id that cannot start. */
  refusedNode: null as string | null,
  workers: [] as Array<{ init: { pipes: Array<{ role: string; shmName?:string }>; meterName?:string; params?:Record<string,any> }; result?:(r:any)=>void; params?:Record<string,any>; sample?:CheckerCapture }>,
  /** When set, every worker's `sendParams` throws it. */
  sendParamsError: null as Error | null,
  decoderSpawnFailure: null as "L"|"R"|null,
  hostNs: 1_000_000_000n,
  permitted: true,
  /** The modelled mirror pose. */
  pose: null as null | Record<"left" | "right", { volts: { x: number; y: number } }>,
  /** The triple `acquireTriple` hands out — built per test (fake cameras). */
  triple: null as unknown,
  /** `pushHomography` calls (the rectify pipes' nominal H). */
  hPushes: [] as Array<{ id: string; hostNs: bigint; h: number[] }>,
}));

vi.mock("@orchestrator/motion-node", async (original) => {
  const m = ctl.motion;
  // The planner keeps the phase of a new period at the instant of the edit.
  const carried = ({ phaseAnchorNs, carryPhase }: ScanPhase) => {
    if (!carryPhase) return phaseAnchorNs;
    const from = BigInt(carryPhase.fromUs) * 1000n;
    const into = ((ctl.hostNs - phaseAnchorNs) % from + from) % from;
    return ctl.hostNs - into * BigInt(carryPhase.toUs) / BigInt(carryPhase.fromUs);
  };
  const standing = new Set<string>();
  const moving = (eye: string) => (eye === "both" ? ["L", "R"] : [eye]).filter(lane => !standing.has(lane));
  const lease = {
    energize: () => {},
    get halted() { return !moving("both").length; },
    moving,
    wake: (eye: string) => ctl.permitted ? (eye === "both" ? ["L", "R"] : [eye]).filter(lane => standing.delete(lane)) : [],
    poseAt: () => ctl.pose,
    setCalibration: () => void m.calibrations++,
    follow: (to: string, whole: Record<string, any>) => {
      const lanes = moving(to), one = to === "both" && lanes.length === 1;
      if (!lanes.length || one && !Object.values(whole).some(Array.isArray)) return [];
      const eye = one ? lanes[0]! : to;
      const target = one ? Object.fromEntries(Object.entries(whole).map(([key, value]) =>
        [key, Array.isArray(value) ? value[eye === "L" ? 0 : 1] : value])) : whole;
      const taken = m.follows.at(-1)?.target;
      if (m.refuseFollow && JSON.stringify(target) !== JSON.stringify(taken)) throw Object.assign(new Error("Range"), { code: "Range" });
      m.follows.push({ eye, target: structuredClone(target) });
      for (const lane of lanes) m.lanes[lane] = structuredClone(target);
      return lanes;
    },
    prepareScan: async () => { await m.searching; return true; },
    scan: (eye: string, program: Program, opts: ScanPhase) => {
      const call = { eye, program: structuredClone(program), ...opts, phaseAnchorNs: carried(opts) };
      const code = m.refuse?.(call);
      if (code) throw Object.assign(new Error(`planner refused: ${code}`), { code });
      m.scans.push(call);
      m.lanes[eye] = "scan";
      const flown = m.flies?.(call);
      const timing = {
        ...fakeTiming(flown ? { ...program, fastest: { periodUs: flown } } : program),
        ...(m.reach !== null && { reach: m.reach }),
      };
      const drawn = { left: eye === "R" ? null : timing, right: eye === "L" ? null : timing, phaseAnchorNs: call.phaseAnchorNs };
      return m.playing ? m.playing.then(() => drawn) : drawn;
    },
    expose: (req: Omit<ExposeCall, "id">) => {
      const id = m.nextRequest++;
      m.cancelled.push(...(req.replaces ?? []));
      m.exposes.push({ id, cameras: [...req.cameras], pulseUs: req.pulseUs, atNs: req.atNs, everyUs: req.everyUs, slot: req.slot, program: req.program });
      return id;
    },
    setTrack: (id: number, pose: Record<string, any>) => void (m.tracks[id] = { ...m.tracks[id], pose }),
    attachTrackSource: (id: number, source: string) => void (m.tracks[id] = { ...m.tracks[id], source }),
    dropTrack: (id: number) => void delete m.tracks[id],
    setReadout: (readout: unknown) => void m.readouts.push(readout),
    linkExposures: (camera: string, sink: string) => {
      const link = { camera, sink, unlinked: false };
      m.links.push(link);
      ctl.events.push(`link ${camera} ${sink}`);
      return () => { link.unlinked = true; ctl.events.push(`unlink ${camera} ${sink}`); };
    },
    cancelExposure: (id: number) => void m.cancelled.push(id),
    onExposure: (cb: (r: any) => void) => {
      m.exposureCbs.push(cb);
      return () => void (m.exposureCbs = m.exposureCbs.filter(x => x !== cb));
    },
    onFault: (cb: (f: any) => void) => {
      const heard = (f: any) => {
        if (f.source === "actuation" && f.kind !== "refused") for (const lane of ["L", "R"]) standing.add(lane);
        cb(f);
      };
      m.faultCbs.push(heard);
      return () => void (m.faultCbs = m.faultCbs.filter(x => x !== heard));
    },
    release: async () => {
      m.released++;
      ctl.events.push("lease-release");
    },
  };
  return {
    ...await original<typeof import("@orchestrator/motion-node")>(),
    motionNode: () => ({
      get bound() { return ctl.controller; },
      actuationPermitted: ctl.permitted,
      laps: "streamed",
      probe: () => null,
      acquire: () => {
        m.acquired++;
        standing.clear();
        return lease;
      },
    }),
    releaseMotionLeases: async () => {},
  };
});

vi.mock("@orchestrator/controller", () => ({
  activeController: () => ctl.controller,
}));

vi.mock("@orchestrator/time-align", () => ({
  hostNowNs: () => ctl.hostNs,
}));

vi.mock("core/Aravis", () => ({
  pushHomography: (id: string, hostNs: bigint, h: Float64Array) => {
    ctl.hPushes.push({ id, hostNs, h: Array.from(h) });
    return true;
  },
}));

vi.mock("@orchestrator/camera-trigger", () => ({
  enableHardwareTrigger: async (lease: { camera: FakeCam }) => {
    ctl.triggerOn.push(lease.camera.serial);
    ctl.cameras.push(`arm ${lease.camera.serial}`);
    // arv_camera_set_trigger resets the activation (camera-trigger.ts).
    lease.camera.features.TriggerMode = "On";
    lease.camera.features.TriggerActivation = "RisingEdge";
    return { lineInverter: null };
  },
  disableHardwareTrigger: async (lease: { camera: FakeCam }) => {
    if (lease.camera.features.ExposureMode === "TriggerWidth")
      throw new Error("Blackfly S refuses TriggerMode=Off while in TriggerWidth");
    ctl.triggerOff.push(lease.camera.serial);
    ctl.cameras.push(`restore ${lease.camera.serial}`);
    lease.camera.features.TriggerMode = "Off";
  },
}));

vi.mock("@orchestrator/diagnostics", () => ({
  report: (scope: string, message: string) =>
    void ctl.reports.push(`${scope}: ${message}`),
  span: () => {},
  timeSpan: async <T>(_n: string, fn: () => Promise<T>) => fn(),
  guarded: (scope: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      ctl.reports.push(`${scope}: ${String(e)}`);
    }
  },
}));

vi.mock("@orchestrator/vision-worker-host", () => ({
  createVisionWorker: (init: (typeof ctl.workers)[number]["init"],result:(r:any)=>void) => {
    if(ctl.decoderSpawnFailure && init.meterName===`win/mirror-link/chip-decoder/${ctl.decoderSpawnFailure}`)throw new Error("decoder spawn failed");
    const w:typeof ctl.workers[number] = { init,result,params:init.params };
    ctl.workers.push(w);
    return {
      captureCheckerFrame: async (side: string, contextId: string, seq: string) => {
        const sample = w.sample;
        return sample?.role === side && sample.readout.source.contextId === contextId &&
          sample.readout.source.seqExact === seq ? structuredClone(sample) : null;
      },
      sendParams: (params:Record<string,any>) => {
        if (ctl.sendParamsError) throw ctl.sendParamsError;
        w.params=params;
      },
      setInput: () => {},
      terminate: () => {
        const i = ctl.workers.indexOf(w);
        if (i >= 0) ctl.workers.splice(i, 1);
      },
    };
  },
}));

vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: ({ settings }: { settings: typeof ctl.settings }) => {
    ctl.settings = settings;
    return { active: false, start: async () => true, stop: async () => true };
  },
}));

vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: (deps: {
    snapshot(reset: boolean, indexed: boolean): any;
    attachments(): Promise<CaptureAttachment | null>;
  }) => {
    ctl.captureSnapshot = deps.snapshot;
    let attachment: CaptureAttachment | null = null;
    const discard = async () => {
      attachment?.release();
      attachment = null;
    };
    return {
      capturing: false,
      activeCapture: Promise.resolve(),
      build: () => {},
      captureShot: async () => {
        await discard();
        attachment = await deps.attachments();
      },
      saveShot: (path: string, options: unknown) => ctl.saveShot!(path, options, deps.snapshot(true, false)),
      getPreview: async () => null,
      save: async (path: string) => {
        await attachment?.save(path);
        await discard();
      },
      discard,
      stop: discard,
    };
  },
  rawTripleShot: () => ({ meta: { fovea: {}, left: {}, right: {} } }),
}));

vi.mock("@orchestrator/registry", () => ({}));

vi.mock("@orchestrator/store-hub", () => ({
  read: async () => structuredClone(ctl.preferences),
  update: async (_path: unknown, patch: Record<string, unknown>) => {
    ctl.saves++;
    Object.assign(ctl.preferences, structuredClone(patch));
  },
}));

vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => ctl.triple,
  loadMotionCalibration: async () => ({ calibration: { mirror: null }, dispose: () => {} }),
  loadIntrinsic: async (camera: { serial: string }) => ({
    undistort: ctl.intrinsicFov[camera.serial]
      ? { fov: { y: ctl.intrinsicFov[camera.serial] } }
      : null,
  }),
}));

import { DEFAULT_EYE_DISPLAY_PROFILE, DEFAULT_SCAN_PROFILE, mirrorLink, type EyeDisplayProfile, type ScanProfile } from "@modules/mirror-link/contract";
import { splitScanProfiles } from "@modules/mirror-link/scan";
import type { VergenceParams } from "@modules/mirror-link/graph";

const savedProfiles = (patch: Partial<ScanProfile>) => splitScanProfiles({ ...DEFAULT_SCAN_PROFILE, ...patch });
const savedDisplay = (patch: Partial<EyeDisplayProfile>) =>
  ({ L: { ...DEFAULT_EYE_DISPLAY_PROFILE, ...patch }, R: { ...DEFAULT_EYE_DISPLAY_PROFILE, ...patch } });
import { graphReport, setGraph } from "@orchestrator/graph";
import { hostNowNs } from "@orchestrator/time-align";
import { memoryGraph } from "./helpers/memory-graph";
import mirrorLinkSession from "@modules/mirror-link/session";
import {
  scanAngles,
  patternOffset,
  sweepUs,
} from "@modules/mirror-link/scan";

// --- fakes -------------------------------------------------------------------

/** A timing-capable fake camera: free-running Timed exposure by default. */
class FakeCam {
  frame_rate_enable = true;
  frame_rate = 60;
  frame_rate_range = { min: 1, max: 60 };
  exposure = 12_000;
  readonly exposure_range = { min: 20, max: 30e6 };
  exposure_auto: "Off" | "Once" | "Continuous" = "Continuous";
  gain = 3;
  gain_auto: "Off" | "Once" | "Continuous" = "Off";
  readonly gain_range = { min: 0, max: 24 };
  readonly gain_available = true;
  readonly gain_auto_available = true;
  trigger_source = "Software";
  /** Reads of the frame geometry and format; a `lost` camera answers none. */
  reads = 0;
  lost = false;
  get pixel_format(): string {
    return this.answer("BayerRG8");
  }
  private answer<T>(value: T): T {
    this.reads++;
    if (this.lost) throw new Error(`${this.serial}: device lost`);
    return value;
  }
  readonly features: Record<string, string> = {
    TriggerSelector: "FrameStart",
    ExposureMode: "Timed",
    TriggerActivation: "RisingEdge",
    TriggerMode: "Off",
    TriggerOverlap: "Off",
  };
  constructor(
    readonly serial: string,
    readonly modes: string[] = ["Timed", "TriggerWidth"],
  ) {}
  getFeatureInt(name: string): number {
    if (name === "Width") return this.answer(64);
    if (name === "Height") return this.answer(48);
    throw new Error(`[${name}] not an integer node`);
  }
  setExposureMode(mode: string): boolean {
    if (!this.modes.includes(mode)) return false;
    this.features.ExposureMode = mode;
    return true;
  }
  getFeature(name: string): string {
    const v = this.features[name];
    if (v === undefined) throw new Error(`[${name}] not found`);
    return v;
  }
  setFeature(name: string, value: string): void {
    this.features[name] = value;
  }
}

/** Fake conversions: a mildly NON-linear angle→volt map per eye (so the
 *  exact-chain check is not trivially linear); A2P.C/undistort scale by 1000. */
const conv = {
  A2V: {
    L: (a: Point2d) => ({
      x: 40 * Math.tan(a.x) + 1,
      y: 38 * Math.tan(a.y) - 2,
    }),
    R: (a: Point2d) => ({
      x: 41 * Math.tan(a.x) - 1,
      y: 39 * Math.tan(a.y) + 2,
    }),
  },
  V2A: {
    L: (v: Point2d) => ({
      x: Math.atan((v.x - 1) / 40),
      y: Math.atan((v.y + 2) / 38),
    }),
    R: (v: Point2d) => ({
      x: Math.atan((v.x + 1) / 41),
      y: Math.atan((v.y - 2) / 39),
    }),
  },
  A2P: { C: (a: Point2d) => ({ x: a.x * 1000, y: a.y * 1000 }) },
  P2A: { C: (p: Point2d) => ({ x: p.x / 1000, y: p.y / 1000 }) },
  // H encodes the angle it was built for, so a test can tell WHICH pose fed it.
  A2H: {
    L: (a: Point2d) => Float64Array.from([1, 0, a.x, 0, 1, a.y, 0, 0, 1]),
    R: (a: Point2d) => Float64Array.from([1, 0, a.x, 0, 1, a.y, 0, 0, -1]),
  },
};

function makeTriple(
  opts: { calibrated?: boolean; modes?: string[]; maxFps?: number } = {},
) {
  const lease = (serial: string) => {
    const camera = new FakeCam(serial, opts.modes);
    if (opts.maxFps !== undefined)
      camera.frame_rate_range = { min: 1, max: opts.maxFps };
    return {
      camera,
      reconfigure: async (fn: () => void) => fn(),
      release: vi.fn(),
    };
  };
  return {
    leases: { L: lease("SL"), C: lease("SC"), R: lease("SR") },
    conv,
    undistort:
      opts.calibrated === false
        ? null
        : {
            calibration: {},
            angular: (pts: Point2d[]) => pts.map((p) => conv.P2A.C(p)),
            sensor_size: { width: 64, height: 48 },
            focal: 1,
            center: { x: 32, y: 24 },
            fov: 1,
          },
    magnification: { L: null, R: null },
    zoomOverride: null,
    baselineMm: null,
    settleTimeUs: 0,
    configPath: [],
  };
}

/** A gate a fake call parks on until `open()`. */
function gate(): { p: Promise<void>; open: () => void } {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

// --- harness -------------------------------------------------------------------

async function settle(n = 12): Promise<void> {
  for (let i = 0; i < n; i++) await flush();
}

let perfNow = 0;

/** The in-memory graph, its node changes in `ctl` and its rings named by node id. */
function watchedGraph() {
  const graph = memoryGraph();
  ctl.emit = graph.emit;
  const nodes = () => graph.report().filter(({ epoch }) => epoch).map(({ id }) => id);
  let held: string[] = [];
  setGraph({
    ...graph,
    apply(owner, description) {
      if (ctl.graphError && description.nodes) throw ctl.graphError;
      if (ctl.refusedNode && description.nodes?.[ctl.refusedNode]) throw new Error("no such node");
      const before = nodes(), applied = graph.apply(owner, description), after = nodes();
      const holding = (description.holds ?? []).filter(({ maxHz }) => !maxHz).map(({ pipe }) => pipe);
      ctl.cameras.push(...holding.filter(id => !held.includes(id)).map(id => `hold ${id}`), ...held.filter(id => !holding.includes(id)).map(id => `release ${id}`));
      held = holding;
      const gone = before.filter(id => !after.includes(id));
      for (const [id, { params }] of Object.entries(description.nodes ?? {})) ctl.params[id] = params;
      if (gone.length) ctl.ending?.(gone);
      ctl.ended.push(...gone);
      ctl.started.push(...after.filter(id => !before.includes(id)));
      return Object.fromEntries(Object.entries(applied).map(([id, ring]) => [id, { ...ring, shmName: `/fv.${id}` }]));
    },
    patch(owner, id, params) {
      ctl.params[id] = params;
      return graph.patch(owner, id, params);
    },
  });
}
const nodeOf = (id: string | null) => graphReport().find((row) => row.id === id);
const inputsOf = (id: string | null) => nodeOf(id)?.inputs.map(({ from }) => from);
const matches = () => graphReport().filter(({ kind }) => kind === "template-match");
const readerRows = () => graphReport().filter(({ kind }) => kind === "chip-decoder");

type Harness = Awaited<ReturnType<typeof harness>>;
async function harness(
  opts: {
    calibrated?: boolean;
    controllerSerial?: string;
    modes?: string[];
    maxFps?: number;
    configureCameras?: (cameras: { L: FakeCam; C: FakeCam; R: FakeCam }) => void;
    decoderSpawnFailure?: "L"|"R";
    optical?: { focalY: number; L: number | null; R: number | null; override?: number };
    state?: Record<string, unknown>;
    graphError?: Error;
  } = {},
) {
  ctl.controller = { connected: true, serialNumber: opts.controllerSerial };
  ctl.hostNs = 1_000_000_000n;
  Object.assign(ctl.motion, {
    follows: [], refuseFollow: false, scans: [], exposes: [], cancelled: [], calibrations: 0, links: [], searching: null, playing: null, reach: null, refuse: null, flies: null, readouts: [], tracks: {}, lanes: {},
    exposureCbs: [], faultCbs: [], acquired: 0, released: 0, nextRequest: 1,
  });
  ctl.captureSnapshot = null;
  ctl.events.length = 0;
  ctl.cameras.length = 0;
  ctl.triggerOn.length = 0;
  ctl.triggerOff.length = 0;
  ctl.reports.length = 0;
  ctl.started.length = ctl.ended.length = 0;
  ctl.ending = null;
  ctl.graphError = opts.graphError ?? null;
  ctl.refusedNode = null;
  watchedGraph();
  ctl.workers.length = 0;
  ctl.sendParamsError = null;
  ctl.decoderSpawnFailure=opts.decoderSpawnFailure??null;
  ctl.spawnFailure = null;
  ctl.hPushes.length = 0;
  const triple = makeTriple(opts);
  const { L, C, R } = triple.leases;
  opts.configureCameras?.({ L: L.camera, C: C.camera, R: R.camera });
  if(opts.optical && triple.undistort) {
    const focalY=opts.optical.focalY;
    Object.assign(triple.undistort,{focal:{x:focalY,y:focalY},position:(points:Point2d[])=>points.map(p=>({x:32+p.x*focalY,y:24+p.y*focalY}))});
    Object.assign(triple,{magnification:{L:opts.optical.L,R:opts.optical.R},zoomOverride:opts.optical.override??null});
  }
  ctl.triple = triple;
  const session = mirrorLinkSession();
  const [serverEp, clientEp] = createEndpointPair();
  const server = new Channel(serverEp);
  const client = new Channel(clientEp);
  session.attach(server);
  const tele: Record<string, any> = {};
  const state: Record<string, any> = {};
  client.on(topic.telemetry("mirror-link"), patch => Object.assign(tele, patch));
  const merge = createDecoderEyeMerger();
  const stream = topic.stream("mirror-link", "ring");
  client.declareFrameInterest(stream);
  client.on(stream, ({ id, wire }) => {
    tele.ring = merge(tele.ring ?? { L: null, R: null }, wire);
    client.emit(topic.streamAck("mirror-link", "ring"), { id });
  });
  client.on(
    topic.state("mirror-link"),
    ({ key, value }: { key: string; value: unknown }) => {
      state[key] = value;
    },
  );
  // Seed state BEFORE activation (a carried-over drawer).
  for (const [k, v] of Object.entries({scan_hz:10,...opts.state}))
    (session.state as Record<string, unknown>)[k] = v;
  session.subscribe(server);
  session.open();
  await settle(30);
  /** The drawing an edit asked for, published by its interval. */
  const drawn = async () => {
    vi.advanceTimersByTime(33);
    await settle();
  };
  await drawn();
  const call = <T = unknown>(cmd: string, arg?: unknown) =>
    client.request<T>(topic.command("mirror-link", cmd), arg);
  const setState = async (key: string, value: unknown) => {
    client.emit(topic.setState("mirror-link"), { key, value });
    await settle();
    await drawn();
  };
  /** The save that follows the last edit. */
  const saved = async () => {
    vi.advanceTimersByTime(300);
    await settle();
  };
  /** Advance host time and the session's telemetry/feed ticker. */
  const tick = async (ms = 40) => {
    perfNow += ms;
    ctl.hostNs = BigInt(Math.round(perfNow * 1e6));
    vi.advanceTimersByTime(ms);
    await settle();
  };
  /** Deliver an exposure record to the session. */
  const record = (r: Record<string, unknown>) => {
    for (const cb of ctl.motion.exposureCbs) cb({
      origin: "request", status: "Ok", cameras: ["L"], id: 1,
      requestId: ctl.motion.exposes.findLast(e => e.cameras[0] === ((r.cameras as string[]) ?? ["L"])[0])?.id ?? null,
      triggerUs: 0n, plannedOpenUs: 0n, triggerNs: ctl.hostNs, pulseUs: 100,
      calibrationId: 1, profile: "baseline", ...r,
    });
  };
  const fault = (f: Record<string, unknown>) => { for (const cb of ctl.motion.faultCbs) cb(f); };
  const lastScan = (eye: "L" | "R") => [...ctl.motion.scans].reverse().find(c => c.eye === eye);
  return {
    session,
    server,
    client,
    tele,
    state,
    call,
    setState,
    saved,
    tick,
    record,
    fault,
    lastScan,
    triple,
  };
}

beforeEach(() => {
  ctl.preferences = {};
  ctl.intrinsicFov = {};
  perfNow = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const close = (a: Point2d, b: Point2d) => {
  expect(a.x).toBeCloseTo(b.x, 12);
  expect(a.y).toBeCloseTo(b.y, 12);
};

const BASELINE = 200;
/** The session's chain at the default drawer (verge 0 → ∞, no shift, no pan). */
function chainVolts(center: Point2d, offset: Point2d) {
  const a = scanAngles(center, offset, BASELINE, Infinity, 0);
  const clamp = (v: Point2d) => ({
    x: Math.min(Math.max(v.x, -170), 170),
    y: Math.min(Math.max(v.y, -170), 170),
  });
  return { left: clamp(conv.A2V.L(a.l)), right: clamp(conv.A2V.R(a.r)) };
}

// --- tests -------------------------------------------------------------------

describe("spec building", () => {
  it("releases a partially built vergence chain and can engage again", async () => {
    const h = await harness();
    ctl.refusedNode = "win/mirror-link/match/R";
    const before = graphReport();
    expect(await h.call("startVergence")).toBe(false);
    expect(matches()).toHaveLength(0);
    expect(graphReport()).toEqual(before);
    ctl.refusedNode = null;
    expect(await h.call("startVergence")).toBe(true);
    expect(matches()).toHaveLength(2);
  });

});

describe("graph edits and the cameras", () => {
  const cameras = (h: Awaited<ReturnType<typeof harness>>) => Object.values(h.triple.leases).map(({ camera }) => camera);
  const chips = (h: Awaited<ReturnType<typeof harness>>, enabled: boolean) =>
    h.setState("decoder_eyes", { L: { enabled, view: "off" }, R: { enabled, view: "off" } });

  it("edit the running graph without reading a camera", async () => {
    const h = await harness({ state: { scan_mode: "sawtooth", alternating: true } });
    expect(await h.call("startScan")).toBe(true);
    await h.tick();
    for (const camera of cameras(h)) camera.reads = 0;
    const nodes = ctl.started.length;
    await chips(h, true);
    await h.setState("scan_hz", 12);
    await h.tick(200);
    await chips(h, false);
    await h.setState("rectify", false);
    await h.setState("rectify", true);
    expect(ctl.started.length).toBeGreaterThan(nodes);
    expect(cameras(h).map(camera => camera.reads)).toEqual([0, 0, 0]);
    await h.call("stopScan"); // writes the cameras' settings back and checks them
    for (const camera of cameras(h)) camera.reads = 0;
    await h.call("startVergence");
    await h.call("stopVergence");
    expect(cameras(h).map(camera => camera.reads)).toEqual([0, 0, 0]);
  });

  it("go on without a camera that dropped off", async () => {
    const h = await harness();
    expect(await h.call("startVergence")).toBe(true);
    h.triple.leases.C.camera.lost = true;
    await h.call("stopVergence");
    expect(h.session.state.auto_vergence).toBe(false);
    await chips(h, true);
    await h.setState("rectify", false);
    expect(graphReport().some(({ id }) => id.includes("undistort") && !id.includes("SC"))).toBe(false);
    h.session.releaseResources();
    await h.session.drained();
    expect(graphReport()).toEqual([]);
    expect(ctl.reports).toEqual([]);
  });
});

/** The snake detector's result for the frame just exposed. */
const phaseSample = (values: object = { misaligned: .5, fault: null }) => ({ kind: "result" as const, frames: [],
  values: { frames: 8, lit: 8, spacingMs: 60, matched: 1, deviceTimestamp: Number(hostNowNs()), ...values } });

describe("streamed scans", () => {
  const DEG = Math.PI / 180;
  const LEAD_NS = 30_000_000n;
  const fastFoveas = ({ L, R }: { L: FakeCam; R: FakeCam }) => { L.frame_rate = R.frame_rate = 500; };

  it("never aims at a non-finite distance: infinity is parallel gaze", async () => {
    await harness();
    for (const { target } of ctl.motion.follows)
      if ("distanceMm" in target) expect(Number.isFinite(target.distanceMm)).toBe(true);
    expect(ctl.motion.follows.length).toBeGreaterThan(0);
  });

  it("aims idle mirrors with follow at the vergence distance, per-eye pads as an angle pair", async () => {
    const h = await harness();
    expect(ctl.motion.calibrations).toBe(1);
    expect(ctl.motion.follows.at(-1)).toEqual({ eye: "both", target: { angles: { x: 0, y: 0 } } });
    await h.call("steerEye", { side: "L", pos: { x: 12, y: -8 } });
    const pair = ctl.motion.follows.at(-1)!;
    expect(pair.eye).toBe("both");
    close(pair.target.angles[0], conv.V2A.L({ x: 12, y: -8 }));
    close(pair.target.angles[1], { x: 0, y: 0 });
    await h.call("steer", { x: 0, y: 0 });
    expect(ctl.motion.follows.at(-1)!.target).toEqual({ angles: { x: 0, y: 0 } });
  });

  it("the pads show where the mirrors are, not what they were told", async () => {
    const h = await harness();
    ctl.pose = { left: { volts: { x: 0, y: 0 } }, right: { volts: { x: 3, y: 0 } } };
    try {
      await h.call("steerEye", { side: "L", pos: { x: 40, y: 0 } });
      await h.tick();
      expect(h.tele.volt).toEqual({ L: { x: 0, y: 0 }, R: { x: 3, y: 0 } });
      await h.call("startScan");
      await h.tick();
      expect(h.tele.volt.L.x).toBeCloseTo(40);
    } finally {
      ctl.pose = null;
    }
  });

  it("streams one ring program per eye against one phase reference, exposing one orbit of each two", async () => {
    const h = await harness({ state: { scan_amp: 0.5, scan_ratio: 0.5, scan_axis_deg: 30 } });
    const start = ctl.hostNs;
    expect(await h.call("startScan")).toBe(true);
    for (const eye of ["L", "R"] as const) {
      const call = h.lastScan(eye)!;
      expect(call.program.shape).toEqual({ kind: "ring", periodUs: 100_000, ampRad: 0.5 * DEG, ratio: 0.5, axisRad: 30 * DEG });
      expect(call.phaseAnchorNs).toBe(start + LEAD_NS);
      expect(ctl.motion.exposes.filter(e => e.cameras[0] === eye)).toEqual([
        { id: expect.any(Number), cameras: [eye], pulseUs: 100_000, atNs: start + LEAD_NS, everyUs: 200_000, slot: 0, program: expect.any(Number) },
      ]);
    }
    expect(h.triple.leases.L.camera.features.ExposureMode).toBe("TriggerWidth");
    const { recordedCameraSettings } = await import("@orchestrator/camera-settings");
    const serial = h.triple.leases.L.camera.serial;
    expect(recordedCameraSettings(serial)).toMatchObject({ exposure_mode: expect.any(String), exposure: expect.any(Number) });
    expect(h.tele.scan).toMatchObject({ mode: "ellipse", period_us: 200_000, valid_fraction: 0.5 });
    const follows = ctl.motion.follows.length;
    await h.call("stopScan");
    await settle();
    expect(recordedCameraSettings(serial)?.exposure_mode).toBeUndefined();
    expect(ctl.motion.cancelled.sort()).toEqual(ctl.motion.exposes.map(e => e.id).sort());
    expect(ctl.motion.follows.length).toBeGreaterThan(follows);
    expect(h.triple.leases.L.camera.features.TriggerMode).toBe("Off");
    expect(h.tele.scan).toBeNull();
  });

  it("refuses with no camera armed when the planner refuses the start", async () => {
    const h = await harness();
    ctl.motion.refuse = call => call.eye === "R" ? "Range" : null;
    expect(await h.call("startScan")).toBe(false);
    await settle();
    expect(h.tele.scan_blocked).toMatchObject({ kind: "refused", text: "R Range" });
    expect(h.tele.scan_refused.R).toEqual({ fault: "Range", keys: ["scan_amp"], detail: "planner refused: Range" });
    expect(h.triple.leases.R.camera.features.TriggerMode).toBe("Off");
  });

  it("keeps the exposures, the arming and the pipes through a target drag", async () => {
    const h = await harness({ state: { scan_mode: "sawtooth", alternating: true } });
    expect(await h.call("startScan")).toBe(true);
    await settle(30);
    const { exposes, cancelled, scans } = ctl.motion;
    const before = [exposes.length, cancelled.length, ctl.triggerOn.length, ctl.started.length, ctl.workers.length];
    const pipes = h.state.scanPipes, flown = scans.length;
    expect(h.tele.scan_settling).toBe(false);
    for (let k = 1; k <= 10; k++) {
      await h.call("steer", { x: 2 * k, y: 0 });
      expect(h.tele.scan_settling).toBe(true);
      await h.tick(50);
    }
    expect(h.tele.scan_settling).toBe(true);
    await h.tick(400);
    expect(h.tele.scan_settling).toBe(false);
    expect(scans.length).toBeGreaterThan(flown + 2);
    close(h.lastScan("L")!.program.center.angles, { x: 0.02, y: 0 });
    const kept = scans.slice(flown).filter(c => c.eye === "L").map(c => c.program.keepTurns ?? false);
    expect(kept).toEqual([...kept.slice(1).fill(true), false]);
    expect([exposes.length, cancelled.length, ctl.triggerOn.length, ctl.started.length, ctl.workers.length]).toEqual(before);
    expect(h.state.scanPipes).toBe(pipes);
  });

  it("writes the newest of a gain drag, saves it once, and echoes nothing the writer sent", async () => {
    const h = await harness();
    const echoes: string[] = [];
    h.client.on(topic.state("mirror-link"), ({ key }: { key: string }) => { echoes.push(key); });
    const saves = ctl.saves;
    const { camera } = h.triple.leases.L;
    let gain = camera.gain, writes = 0;
    Object.defineProperty(camera, "gain", { get: () => gain, set: (v: number) => { gain = v; writes++; } });
    for (let dB = 4; dB <= 13; dB++) h.client.emit(topic.setState("mirror-link"), { key: "preview_gain", value: dB });
    await settle(30);
    expect(gain).toBe(13);
    expect(writes).toBeLessThan(5);
    expect(echoes).not.toContain("preview_gain");
    await h.saved();
    expect(ctl.saves).toBe(saves + 1);
  });

  it("reports what the planner's drawing leaves of the scan, per eye", async () => {
    const h = await harness({ state: { scan_mode: "sawtooth" } });
    expect(await h.call("startScan")).toBe(true);
    await h.tick();
    for (const eye of ["L", "R"]) {
      expect(h.tele.scan_refused[eye]).toBeNull();
      expect(h.tele.scan_eyes[eye].residual).toMatchObject({ reach: .9, errorRad: 4e-4, clean: false });
      const [asked, flown] = [h.tele.scan_path[eye], h.tele.scan_flown[eye]];
      expect(flown[1].x - flown[0].x).toBeCloseTo(.9 * (asked[1].x - asked[0].x), 4);
    }
  });

  it("carries a new rate on from the phase the mirror is at: coalesced, new exposures before the old ones go", async () => {
    const h = await harness();
    const start = ctl.hostNs;
    await h.call("startScan");
    const scans = ctl.motion.scans.length;
    for (const hz of [11, 12, 13]) h.client.emit(topic.setState("mirror-link"), { key: "scan_hz", value: hz });
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    const replans = ctl.motion.scans.slice(scans);
    expect(replans.map(c => c.eye).sort()).toEqual(["L", "R"]);
    for (const c of replans) {
      expect(c.program.shape.periodUs).toBe(Math.round(1e6 / 13));
      // Now a frame of the old rate is 170 ms of 200 through.
      const into = Number(start - c.phaseAnchorNs) / 1e6;
      expect(into / (2 * 1000 / 13)).toBeCloseTo(0.85, 4);
    }
    expect(ctl.triggerOff).toEqual([]);
    expect(h.tele.scan.hz).toBe(13);
    expect(ctl.motion.cancelled).toHaveLength(2);
  });

  it("keeps the running program when the planner refuses an edit and marks the edited control", async () => {
    const h = await harness();
    await h.call("startScan");
    const before = h.lastScan("L")!.program.shape;
    ctl.motion.refuse = () => "Range";
    await h.setState("scan_amp", 1.5);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.lastScan("L")!.program.shape).toEqual(before);
    expect(h.tele.scan_refused).toMatchObject({ L: { fault: "Range", keys: ["scan_amp"] }, R: { fault: "Range", keys: ["scan_amp"] } });
    expect(h.tele.scan).not.toBeNull();
    expect(h.tele.scan_eyes.L).toMatchObject({ valid_fraction: .5, residual: { reach: .9, errorRad: 4e-4 }, limited_by: "acceleration" });
    expect(h.tele.scan_flown.L).toHaveLength(49);
    expect(h.tele.scan_flown.L[0]).not.toEqual(h.tele.scan_path.L[0]);
    ctl.motion.refuse = null;
    await h.setState("scan_amp", 1);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.lastScan("L")!.program.shape.ampRad).toBeCloseTo(DEG);
    expect(h.tele.scan_refused).toEqual({ L: null, R: null });
  });

  it("an edit superseded before it is drawn blames no control and leaves the scan running", async () => {
    const h = await harness();
    await h.call("startScan");
    const before = h.lastScan("L")!.program.shape;
    ctl.motion.refuse = () => "Superseded";
    await h.setState("scan_amp", 1.5);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.lastScan("L")!.program.shape).toEqual(before);
    expect(h.tele.scan_refused).toEqual({ L: null, R: null });
    expect(h.tele.scan).not.toBeNull();
    ctl.motion.refuse = null;
    await h.setState("scan_amp", 1);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.lastScan("L")!.program.shape.ampRad).toBeCloseTo(DEG);
  });

  it("a stop ends the wait for the planner's turns, and the scan never flies", async () => {
    const h = await harness();
    let found!: () => void;
    ctl.motion.searching = new Promise(resolve => { found = resolve; });
    const starting = h.call("startScan");
    await settle(30);
    expect(ctl.motion.scans).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(h.tele.scan_preparing).toBe(true);
    await h.call("stopScan");
    await starting;
    expect(h.tele.scan_preparing).toBe(false);
    found();
    await settle(30);
    expect(ctl.motion.scans).toHaveLength(0);
    expect(h.tele.scan).toBeNull();
  });

  it("flies an edit made while the start was preparing", async () => {
    const h = await harness();
    let found!: () => void;
    ctl.motion.searching = new Promise(resolve => { found = resolve; });
    const starting = h.call("startScan");
    await settle(30);
    await h.setState("scan_hz", 20);
    found();
    expect(await starting).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.tele.scan.hz).toBe(20);
  });

  it("clears a refused edit when the control returns to the running value", async () => {
    const h = await harness();
    ctl.motion.reach = 1;
    await h.setState("scan_amp", 1);
    await h.call("startScan");
    const scans = ctl.motion.scans.length;
    ctl.motion.refuse = () => "Range";
    await h.setState("scan_amp", 1.5);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.tele.scan_refused.L).toEqual({ fault: "Range", keys: ["scan_amp"], detail: "planner refused: Range" });
    expect(h.tele.scan_flown.L).not.toBeNull();
    await h.setState("scan_amp", 1);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.tele.scan_flown.L).toBeNull();
    expect(h.tele.scan_refused).toEqual({ L: null, R: null });
    expect(ctl.motion.scans).toHaveLength(scans);
  });

  it("a replan the planner refuses later leaves the lane on its scan; only the exposures follow it back", async () => {
    const h = await harness();
    await h.call("startScan");
    await h.setState("scan_hz", 20);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.lastScan("L")!.program.shape.periodUs).toBe(50_000);
    const scans = ctl.motion.scans.length;
    h.fault({ source: "planner", kind: "plan", lane: "L", detail: "Range", index: null });
    await settle(30);
    expect(ctl.motion.scans).toHaveLength(scans);
    expect(ctl.motion.exposes.filter(e => e.cameras[0] === "L").at(-1)).toMatchObject({ everyUs: 200_000, pulseUs: 100_000 });
    expect(h.tele.scan_refused.L).toEqual({ fault: "Range", keys: ["scan_hz"] });
    expect(h.tele.scan_eyes.L.hz).toBe(10);
    expect(h.tele.scan_eyes.R.hz).toBe(20);
  });

  it("draws the sawtooth as a one-row raster with the fastest return, its window inside the planner's sweep", async () => {
    const h = await harness({ state: { scan_mode: "sawtooth", scan_amp: 1, scan_axis_deg: 30, saw_window: [0.25, 0.75] } });
    expect(h.tele.scan_scope.L.validFraction).toBeNull();
    expect(await h.call("startScan")).toBe(true);
    const program = h.lastScan("L")!.program;
    expect(program.fastest).toEqual({ periodUs: 100_000 });
    expect(program.shape).toMatchObject({ kind: "raster", rows: 1, ampXRad: DEG, ampYRad: 0 });
    expect(program.shape.axisRad).toBeCloseTo(30 * DEG);
    const sweepUs = 100_000 - BACK_US;
    expect(ctl.motion.exposes.find(e => e.cameras[0] === "L")).toMatchObject({ pulseUs: sweepUs / 2, everyUs: 100_000, slot: 0 });
    expect(h.tele.scan.valid_fraction).toBeCloseTo(sweepUs / 100_000);
    expect(h.tele.scan.fastest).toBe(true);
    await h.tick();
    expect(h.tele.scan_scope.L).toMatchObject({ validFraction: sweepUs / 100_000, sweeps: [{ startUs: 0, lengthUs: sweepUs }] });
    expect(h.tele.scan_scope.L.markers).toEqual([{ tOffsetUs: sweepUs / 4, pulseUs: sweepUs / 2 }]);
  });

  it("streams the snake and stacks its batches through a raster-stack pipe retired on stop", async () => {
    const h = await harness({ maxFps: 500, configureCameras: fastFoveas, state: { scan_mode: "zigzag", zigzag_rows: 8, zigzag_batch_rows: 2,
      zigzag_row_duration_us: 4000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 5000 } });
    expect(await h.call("startScan"), h.tele.scan_blocked).toBe(true);
    expect(h.lastScan("R")!.program).toMatchObject({ shape: { kind: "snake", rows: 8 }, fastest: { periodUs: 45_000, keepPitch: true } });
    // The fake planner draws 4375 µs rows on a 5375 µs stride; each batch runs from its first row's sweep to its last's.
    // A batch opens 1 ms after the one before closes, inside the 2 ms readout: odd batches expose the next frame.
    const right = ctl.motion.exposes.filter(e => e.cameras[0] === "R");
    expect(right.map(e => e.pulseUs)).toEqual([9750, 9750, 9750, 9750]);
    const periodNs = 90_000_000;
    expect(right.map(e => ((Number(e.atNs - right[0]!.atNs) % periodNs) + periodNs) % periodNs)).toEqual([0, 21.5e6, 55.75e6, 77.25e6]);
    expect(right.every(e => e.everyUs === 90_000)).toBe(true);
    expect(right.map(e => e.slot)).toEqual([0, 1, 2, 3]);
    expect(h.tele.scan_eyes.R.batches).toEqual([0, 2, 1, 3]);
    expect(h.tele.scan_eyes.R.drawn).toMatchObject({ row_us: 4375, pitch_us: 5375 });
    expect(new Set(right.map(e => e.program)).size).toBe(1);
    expect(ctl.started.filter(id => id.includes("/raster-stack/"))).toHaveLength(2);
    const pipes = h.session.state.scanPipes;
    expect(pipes.R).toContain("/raster-stack/");
    expect(ctl.motion.links.map(l => [l.camera, l.sink])).toEqual([["L", pipes.L], ["R", pipes.R]]);
    await h.call("stopScan");
    expect(h.session.state.scanPipes).toEqual({ L: null, R: null });
    expect(ctl.ended).toEqual([pipes.L, pipes.R]);
    expect(ctl.motion.links.every(l => l.unlinked)).toBe(true);
    expect(ctl.events.indexOf(`unlink R ${pipes.R}`)).toBeGreaterThan(-1);
  });

  it("asks once for a snake's period and exposes at the period the planner flies", async () => {
    const h = await harness({ maxFps: 500, configureCameras: fastFoveas, state: { scan_mode: "zigzag", zigzag_rows: 8, zigzag_batch_rows: 2,
      zigzag_row_duration_us: 4000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 5000 } });
    ctl.motion.flies = call => (call.program.fastest?.periodUs ?? 0) < 60_000 ? 65_000 : null;
    const started = h.call("startScan");
    await vi.advanceTimersByTimeAsync(50);
    expect(await started, h.tele.scan_blocked).toBe(true);
    expect(ctl.motion.scans.map(s => s.eye)).toEqual(["L", "R"]);
    expect(h.lastScan("R")!.program.fastest).toEqual({ periodUs: 45_000, keepPitch: true });
    expect(h.lastScan("R")!.program.shape).toMatchObject({ kind: "snake", rows: 8, rowUs: 4000 });
    expect(ctl.motion.exposes.filter(e => e.cameras[0] === "R").every(e => e.everyUs === 2 * 65_000)).toBe(true);
    expect(ctl.motion.readouts.at(-1)).toEqual({ L: 2000, R: 2000 });
    expect(h.tele.scan_refused).toEqual({ L: null, R: null });
  });

  it("optical lock moves only the eye's phase anchor, after the previous exposures drained", async () => {
    const h = await harness({ maxFps: 500, configureCameras: fastFoveas, state: { scan_mode: "zigzag", zigzag_rows: 16, zigzag_batch_rows: 4,
      zigzag_row_duration_us: 4000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 20_000,
      snake_lock: { L: true, R: false } } });
    await h.call("startScan");
    await settle(30);
    const phase = ctl.workers.find(w => w.init.meterName === "snake-phase/L")!;
    expect(phase.init.params).toMatchObject({ kind: "snake-phase", rows: 16, stacked: true, samples: [0, 1, 2, 3] });
    expect(phase.init.params.gapsUs).toHaveLength(4);
    const before = h.lastScan("L")!;
    phase.result!(phaseSample());
    expect(h.lastScan("L")).toBe(before);
    // Batches inside the 2 ms readout alternate frames: the previous offset drains over two 200 ms frames.
    await h.tick(400);
    await h.tick(800);
    phase.result!(phaseSample());
    await settle();
    const moved = h.lastScan("L")!;
    expect(moved.program).toEqual(before.program);
    expect(h.tele.snake_feedback.L).toMatchObject({ status: "Searching", misaligned: .5, fault: null });
    const left = ctl.motion.exposes.filter(e => e.cameras[0] === "L");
    const [first, last] = [left.slice(0, 4), left.slice(-4)];
    expect(last.map(e => e.slot)).toEqual([0, 1, 2, 3]);
    expect(last[0]!.program).not.toBe(first[0]!.program);
    expect(ctl.started.filter(id => id.includes("/raster-stack/"))).toHaveLength(2);
    expect(moved.phaseAnchorNs - before.phaseAnchorNs).toBe(BigInt(h.tele.snake_feedback.L.offsetUs * 1000));
    expect(moved.phaseAnchorNs).not.toBe(before.phaseAnchorNs);
  });

  it("reports what the detector sees, and why it reads no alignment, without moving the scan", async () => {
    const h = await harness({ maxFps: 500, configureCameras: fastFoveas, state: { scan_mode: "zigzag", zigzag_rows: 16, zigzag_batch_rows: 4,
      zigzag_row_duration_us: 4000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 20_000,
      snake_lock: { L: true, R: false } } });
    await h.call("startScan");
    await settle(30);
    const phase = ctl.workers.find(w => w.init.meterName === "snake-phase/L")!;
    expect(h.tele.snake_feedback.L).toMatchObject({ status: "Searching", frames: 0, matched: null, misaligned: null });
    const before = h.lastScan("L");
    phase.result!(phaseSample({ frames: 40, lit: 0, matched: .5 }));
    await settle();
    expect(h.tele.snake_feedback.L).toMatchObject({ status: "Searching", frames: 40, lit: 0, spacingMs: 60, matched: .5 });
    await h.tick(400);
    await h.tick(800);
    phase.result!(phaseSample({ misaligned: null, fault: "small" }));
    await settle();
    expect(h.tele.snake_feedback.L).toMatchObject({ status: "Unreadable", misaligned: null, fault: "small" });
    expect(h.lastScan("L")).toBe(before);
  });

  it("optical lock waits out an edit and steps from its phase", async () => {
    const h = await harness({ maxFps: 500, configureCameras: fastFoveas, state: { scan_mode: "zigzag", zigzag_rows: 16, zigzag_batch_rows: 4,
      zigzag_row_duration_us: 4000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 20_000,
      snake_lock: { L: true, R: false } } });
    await h.call("startScan");
    await settle(30);
    await h.tick(400);
    await h.tick(800);
    const sample = () => ctl.workers.filter(w => w.init.meterName === "snake-phase/L").at(-1)!.result!(phaseSample());
    const before = h.lastScan("L")!;
    let play!: () => void;
    ctl.motion.playing = new Promise(resolve => { play = resolve; });
    h.client.emit(topic.setState("mirror-link"), { key: "zigzag_phase", value: 1 });
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    const edited = h.lastScan("L")!;
    expect(edited.phaseAnchorNs).not.toBe(before.phaseAnchorNs);
    await h.tick(400);
    await h.tick(800);
    sample();
    await settle();
    expect(h.lastScan("L")).toBe(edited);
    ctl.motion.playing = null;
    play();
    await vi.advanceTimersByTimeAsync(1000);
    await settle(30);
    await h.tick(400);
    await h.tick(800);
    sample();
    await settle();
    expect(h.tele.snake_feedback.L.offsetUs).not.toBe(0);
    expect(h.lastScan("L")!.phaseAnchorNs - edited.phaseAnchorNs).toBe(BigInt(h.tele.snake_feedback.L.offsetUs * 1000));
  });

  it.each([
    ["the fine phase", (h: Awaited<ReturnType<typeof harness>>) => h.client.emit(topic.setState("mirror-link"), { key: "zigzag_phase", value: 1 })],
    ["the scan's shape", (h: Awaited<ReturnType<typeof harness>>) => h.setState("zigzag_amp_x", 1)],
    ["the scan gain, a slow write,", (h: Awaited<ReturnType<typeof harness>>) => {
      const { camera } = h.triple.leases.L;
      let { gain } = camera;
      Object.defineProperty(camera, "gain", { configurable: true, get: () => gain, set: (v: number) => { gain = v; ctl.hostNs += 500_000_000n; } });
      return h.call("patchDisplayProfile", { side: "L", patch: { scan_gains: { zigzag: 9 } } });
    }],
  ])("editing %s ends the optical lock's Tracking at once, until pictures taken after it", async (_, edit) => {
    const h = await harness({ maxFps: 500, configureCameras: fastFoveas, state: { scan_mode: "zigzag", zigzag_rows: 16, zigzag_batch_rows: 4,
      zigzag_row_duration_us: 4000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 20_000,
      snake_lock: { L: true, R: false } } });
    await h.call("startScan");
    await settle(30);
    await h.tick(400);
    await h.tick(800);
    const look = () => ctl.workers.filter(w => w.init.meterName === "snake-phase/L").at(-1)!.result!(phaseSample({ misaligned: .05, fault: null }));
    look(); look(); await settle();
    expect(h.tele.snake_feedback.L.status).toBe("Tracking");
    const { offsetUs } = h.tele.snake_feedback.L;
    await edit(h);
    await settle(30);
    expect(h.tele.snake_feedback.L).toMatchObject({ status: "Searching", misaligned: null, offsetUs });
    look(); look(); await settle();
    expect(h.tele.snake_feedback.L.status).toBe("Searching");
    await vi.advanceTimersByTimeAsync(1000);
    await settle(30);
    await h.tick(400);
    await h.tick(800);
    look(); look(); await settle();
    expect(h.tele.snake_feedback.L.status).toBe("Tracking");
  });

  it("keeps the way the clocks drift when a timing edit replaces the optical lock", async () => {
    const h = await harness({ maxFps: 500, configureCameras: fastFoveas, state: { scan_mode: "zigzag", zigzag_rows: 16, zigzag_batch_rows: 4,
      zigzag_row_duration_us: 4000, zigzag_row_blank_us: 1000, zigzag_flyback_blank_us: 20_000,
      snake_lock: { L: true, R: false } } });
    await h.call("startScan");
    const locks = () => ctl.workers.filter(w => w.init.meterName === "snake-phase/L");
    const wait = async () => { await vi.advanceTimersByTimeAsync(1000); await settle(30); await h.tick(400); await h.tick(800); };
    const look = async (misaligned: number) => {
      await wait();
      const before = h.tele.snake_feedback.L.offsetUs;
      locks().at(-1)!.result!(phaseSample({ misaligned, fault: null }));
      await settle(30);
      return h.tele.snake_feedback.L.offsetUs - before;
    };
    await look(.05); await look(.05);
    expect(await look(.14)).toBeGreaterThan(0);
    expect(await look(.3)).toBeLessThan(0);
    await look(.05); await look(.05);
    expect(h.tele.snake_feedback.L.status).toBe("Tracking");
    const replaced = locks().at(-1);
    await h.setState("zigzag_row_duration_us", 4400);
    await wait();
    expect(locks().at(-1)).not.toBe(replaced);
    expect(h.tele.snake_feedback.L.status).toBe("Searching");
    await look(.05); await look(.05);
    expect(h.tele.snake_feedback.L.status).toBe("Tracking");
    expect(await look(.14)).toBeCloseTo(-.14 * 5400 / 16, 0);
  });

  it("counts exposure records and warns once when none confirm for ten periods", async () => {
    const h = await harness({ state: { scan_hz: 50 } });
    await h.call("startScan");
    h.record({ status: "Ok", cameras: ["L"], triggerUs: 1250n, plannedOpenUs: 1000n });
    h.record({ status: "Late", cameras: ["R"] });
    h.record({ status: "Timeout", cameras: ["R"] });
    h.record({ status: "Cancelled", cameras: ["R"] });
    await h.tick(40);
    expect(h.tele.perf.motion).toMatchObject({
      running: true, exposures: { ok: 1, late: 1, missed: 1, other: 0 }, lateness_us: 250, stalled: false,
    });
    await h.tick(500);
    await h.tick(500);
    expect(h.tele.perf.motion.stalled).toBe(true);
    expect(ctl.reports.filter(r => r.includes("no fovea exposure confirmed"))).toHaveLength(1);
    h.record({ status: "Ok", cameras: ["L"] });
    h.record({ status: "Ok", cameras: ["R"] });
    await h.tick(40);
    expect(h.tele.perf.motion.stalled).toBe(false);
  });

  it("blames no cable for exposures missing during an edit or for fewer than ten periods", async () => {
    const h = await harness({ state: { scan_hz: 50 } });
    await h.call("startScan");
    const ok = () => { for (const eye of ["L", "R"] as const) h.record({ status: "Ok", cameras: [eye] }); };
    const warnings = () => ctl.reports.filter(r => r.includes("no fovea exposure confirmed"));
    ok();
    await h.tick(120);
    expect(h.tele.perf.motion.stalled).toBe(false);
    ok();
    for (let k = 0; k < 10; k++) {
      await h.setState("scan_amp", 0.5 + k / 50);
      await h.tick(40);
    }
    expect(h.tele.scan_settling).toBe(true);
    expect(warnings()).toEqual([]);
    ok();
    await h.tick(400);
    await h.tick(300);
    expect(warnings()).toEqual([]);
    await h.tick(200);
    expect(warnings()).toHaveLength(1);
  });

  it("waits for an eye's first exposure record before it warns of unconfirmed exposures", async () => {
    const h = await harness();
    await h.call("startScan");
    await h.tick(500);
    await h.tick(40);
    expect(h.tele.perf.motion.stalled).toBe(false);
    expect(ctl.reports.filter(r => r.includes("no fovea exposure confirmed"))).toHaveLength(0);
    h.record({ status: "Ok", cameras: ["L"] });
    h.record({ status: "Ok", cameras: ["R"] });
    await h.tick(40);
    expect(h.tele.perf.motion.stalled).toBe(false);
  });

  it("teardown stops the scan and restores the cameras before releasing the lease", async () => {
    const h = await harness();
    await h.call("startScan");
    h.session.releaseResources();
    await h.session.drained();
    expect(ctl.motion.released).toBe(1);
    expect(ctl.motion.cancelled).toHaveLength(2);
    expect(h.triple.leases.L.camera.features.TriggerMode).toBe("Off");
    expect(ctl.events).toEqual(["lease-release"]);
  });
});

describe("a running scan keeps its cameras acquiring", () => {
  const steps = (h: Harness) => {
    const [l, r] = (["L", "R"] as const).map(eye => h.triple.leases[eye].camera.serial);
    const both = (what: string, at = (serial: string) => serial) => [`${what} ${at(l!)}`, `${what} ${at(r!)}`];
    return { hold: both("hold", nodeId.convert), arm: both("arm"), restore: both("restore"), release: both("release", nodeId.convert) };
  };

  it("held before a camera is armed, through a new pattern, and until the cameras are restored", async () => {
    const h = await harness(), { hold, arm, restore, release } = steps(h);
    expect(await h.call("startScan"), h.tele.scan_blocked).toBe(true);
    await h.setState("scan_mode", "zigzag");
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.lastScan("L")!.program.shape.kind).toBe("snake");
    expect(ctl.cameras.slice(0, 4)).toEqual([...hold, ...arm]);
    expect(ctl.cameras.filter(step => /^(hold|release)/.test(step))).toEqual(hold);
    ctl.cameras.length = 0;
    await h.call("stopScan");
    expect(ctl.cameras.slice(0, 2).sort()).toEqual(restore.sort());
    expect(ctl.cameras.slice(2)).toEqual(release);
  });

  it("let go after a start that failed with the cameras armed", async () => {
    const h = await harness({ modes: ["Timed"] }), { hold, release } = steps(h);
    Object.defineProperty(h.triple.leases.R.camera, "exposure_range", { value: { min: 20, max: 90_000 } });
    expect(await h.call("startScan")).toBe(false);
    expect(ctl.cameras.slice(0, 2)).toEqual(hold);
    expect(ctl.cameras.slice(-2)).toEqual(release);
  });

  it("let go after the cameras are restored when the visit closes", async () => {
    const h = await harness(), { restore, release } = steps(h);
    await h.call("startScan");
    ctl.cameras.length = 0;
    h.session.releaseResources();
    await h.session.drained();
    expect(ctl.cameras.slice(0, 2).sort()).toEqual(restore.sort());
    expect(ctl.cameras.slice(2)).toEqual(release);
  });
});

describe("start / stop", () => {
  it("refuses without a controller and touches no camera", async () => {
    const h = await harness();
    ctl.controller = null;
    expect(await h.call("startScan")).toBe(false);
    await settle();
    expect(h.tele.scan_blocked).toMatchObject({ kind: "noController" });
    expect(ctl.motion.scans).toHaveLength(0);
    expect(ctl.triggerOn).toEqual([]);
  });

  it("refuses a Timed ring start when the camera cannot expose one full orbit", async () => {
    const h = await harness({ modes: ["Timed"] });
    Object.defineProperty(h.triple.leases.R.camera, "exposure_range", {
      value: { min: 20, max: 90_000 },
    });
    const follows = ctl.motion.follows.length;
    expect(await h.call("startScan")).toBe(false);
    expect(h.tele.scan_blocked).toMatchObject({ kind: "exposure", text: "R exposure" });
    expect(ctl.motion.exposes).toHaveLength(0);
    expect(ctl.motion.follows.length).toBeGreaterThan(follows);
    expect(h.triple.leases.R.camera.features.TriggerMode).toBe("Off");
  });

  it("reads the maximum frame rate AFTER the triggered timing (the pre-scan exposure caps it)", async () => {
    const h = await harness({ modes: ["Timed"] });
    for (const side of ["L", "R"] as const) {
      const cam = h.triple.leases[side].camera;
      cam.exposure = 200_000; // pre-scan: 200 ms → 5 fps
      Object.defineProperty(cam, "frame_rate_range", {
        get: () => ({ min: 1, max: Math.min(500, 1e6 / cam.exposure) }),
      });
    }
    expect(await h.call("startScan")).toBe(true);
    await settle();
    expect(h.tele.scan.exposure_us).toEqual({ L: 100_000, R: 100_000 });
    expect(h.tele.scan.mismatch).toBe(false);
  });

  it("the readout check uses SensorReadoutTime when readable", async () => {
    // The sensor reports 210 ms readout across a 200 ms ring frame.
    const h = await harness({
      maxFps: 500,
      state: { scan_mode: "ellipse" },
    });
    h.triple.leases.R.camera.features.SensorReadoutTime = "210000";
    await h.call("startScan");
    await settle();
    expect(h.tele.scan.mismatch_reason).toContain("sensor readout");
    // Without the node the 2 ms of 1 / 500 fps passes.
    const u = await harness({
      maxFps: 500,
      state: { scan_mode: "ellipse" },
    });
    await u.call("startScan");
    await settle();
    expect(u.tele.scan.mismatch).toBe(false);
  });

  it("sets TriggerOverlap = ReadOut while scanning and restores it", async () => {
    const h = await harness();
    await h.call("startScan");
    expect(h.triple.leases.L.camera.features.TriggerOverlap).toBe("ReadOut");
    expect(h.triple.leases.R.camera.features.TriggerOverlap).toBe("ReadOut");
    await h.call("stopScan");
    await settle();
    expect(h.triple.leases.L.camera.features.TriggerOverlap).toBe("Off");
  });

  it("refuses a scan faster than a fovea's armed maximum frame rate", async () => {
    const h = await harness();
    h.triple.leases.R.camera.frame_rate_range = { min: 1, max: 4 };
    expect(await h.call("startScan")).toBe(false); // 5 Hz > 4 fps
    expect(h.tele.scan_blocked).toMatchObject({ kind: "cameraRate", text: "R camera rate" });
  });

  it("a refused restore write is reported; the rest still lands", async () => {
    const h = await harness();
    await h.call("startScan");
    const L = h.triple.leases.L.camera;
    const orig = L.setFeature.bind(L);
    L.setFeature = (n: string, v: string) => {
      if (n === "TriggerActivation") throw new Error("locked");
      orig(n, v);
    };
    await h.call("stopScan");
    await settle();
    expect(L.features.ExposureMode).toBe("Timed");
    expect(L.features.TriggerOverlap).toBe("Off");
    expect(L.exposure_auto).toBe("Continuous");
    expect(
      ctl.reports.some(
        (r) =>
          r.includes("restore incomplete") && r.includes("L TriggerActivation"),
      ),
    ).toBe(true);
  });
});



describe("telemetry", () => {
  it("publishes the path and windows in px — {0,0}/empty uncalibrated", async () => {
    const h = await harness();
    await h.setState("scan_amp", 1);
    expect(h.tele.scan_path.L).toHaveLength(48);
    expect(h.tele.scan_path_px).toHaveLength(48);
    expect(h.tele.scan_window_px).toHaveLength(1);
    ctl.preferences={};
    ctl.preferences.scan_axis_deg=0;
    if(ctl.preferences.scan_profiles)(ctl.preferences.scan_profiles as any).L.scan_axis_deg=0;
    ctl.preferences={};
    const u = await harness({ calibrated: false });
    expect(u.tele.scan_path.L.length).toBe(48);
    expect(u.tele.scan_path_px).toEqual([]);
    expect(u.tele.scan_window_px).toEqual([]);
    expect(u.tele.scan_center_px).toEqual({ x: 0, y: 0 });
  });

  it("projects Snake's outer row endpoints for each eye and the wide preview", async () => {
    const h = await harness({ state: { scan_mode: "zigzag", zigzag_rows: 8 } });
    const p = h.state.scan_profiles.L;
    const x = p.zigzag_amp_x * Math.PI / 180;
    const y = p.zigzag_amp_y * Math.PI / 180;
    const corners = [{ x: -x, y: -y }, { x, y: -y }, { x, y }, { x: -x, y }];
    const center = conv.P2A.C(h.tele.scan_center_px);
    const volts = corners.map(offset => chainVolts(center, offset));

    expect(h.tele.scan_zone.L).toEqual(volts.map(v => v.left));
    expect(h.tele.scan_zone.R).toEqual(volts.map(v => v.right));
    expect(h.tele.scan_zone_px).toEqual(corners.map(o => conv.A2P.C({ x: center.x + o.x, y: center.y + o.y })));
    expect(h.tele.scan_path).toEqual({ L: [], R: [] });
    expect(h.tele.scan_path_px).toEqual([]);
    expect(h.tele.scan_window_px).toEqual([]);

    await h.setState("scan_synced", false);
    await h.setState("scan_profiles", {
      ...h.state.scan_profiles,
      L: { ...h.state.scan_profiles.L, scan_mode: "ellipse" },
    });
    expect(h.tele.scan_zone.L).toBeNull();
    expect(h.tele.scan_zone.R).toEqual(volts.map(v => v.right));
    expect(h.tele.scan_zone_px).toBeNull();
    expect(h.tele.scan_path.L).toHaveLength(48);
    expect(h.tele.scan_path_px).toHaveLength(48);
  });

  it("publishes scan_path_closed WITH the path: ellipse ratio > 0 only", async () => {
    const h = await harness();
    expect(h.tele.scan_path_closed).toBe(true); // the default circle
    await h.setState("scan_ratio", 0.4);
    expect(h.tele.scan_path_closed).toBe(true);
    await h.setState("scan_ratio", 0);
    expect(h.tele.scan_path_closed).toBe(false); // a line
    await h.setState("scan_ratio", 1);
    expect(h.tele.scan_path_closed).toBe(true);
    await h.setState("scan_mode", "sawtooth");
    expect(h.tele.scan_path_closed).toBe(false);
  });

  it("publishes the demanded scan center even at amplitude 0", async () => {
    const h = await harness();
    await h.call("steer", { x: 20, y: -10 });
    await h.tick();
    expect(h.tele.scan_center_px.x).toBeCloseTo(20, 9);
    expect(h.tele.scan_center_px.y).toBeCloseTo(-10, 9);
    await h.setState("scan_axis_deg", 90);
    await h.setState("scan_amp", 0);
    expect(h.tele.scan_center_px).toEqual({ x: 20, y: -10 });
  });

});

// --- lifecycle interleavings (review round 1, spec §lifecycle) ---------------




describe("lifecycle: round-2 interleavings", () => {
  it("a gain write queued during teardown is ignored (it would land after the restore)", async () => {
    const h = await harness();
    await h.call("startScan");
    const g = gate();
    ctl.openGate = g.p;
    await h.setState("scan_amp", 0.9); // the restart parks the op chain on its open
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    h.session.releaseResources(); // teardown queues its stop + gain restore
    await settle();
    await h.setState("gain", 12); // queued AFTER the teardown op
    g.open();
    await settle(60);
    expect(h.triple.leases.L.camera.gain).toBe(3);
    expect(h.triple.leases.R.camera.gain).toBe(3);
  });

});


describe("nits", () => {
  it("clamps scan_amp and writes it back", async () => {
    const h = await harness();
    await h.setState("scan_amp", 5);
    expect(h.state.scan_amp).toBe(2);
    await h.setState("scan_amp", -1);
    expect(h.state.scan_amp).toBe(0);
  });
});

describe("zigzag scan", () => {
  it("prevents a short tail from overrunning a fixed-duration camera", async () => {
    const h = await harness({ modes: ["Timed"], state: { scan_mode: "zigzag", zigzag_batch_rows: 3 } });
    expect(await h.call("startScan")).toBe(false);
    expect(h.tele.scan_blocked).toMatchObject({ kind: "exposure", title: expect.stringContaining("does not match every window") });
    expect(ctl.started.filter(id => id.includes("/raster-stack/"))).toEqual([]);
  });

  it("alternates frames when row batches open within the readout, and the check passes the same windows", async () => {
    const h = await harness({ state: { scan_mode: "zigzag", zigzag_batch_rows: 1 } });
    expect(await h.call("startScan")).toBe(true);
    expect(h.tele.scan.period_us).toBe(2 * 160_000);
    const opens = h.tele.scan.windows.map((w: { t_offset_us: number }) => w.t_offset_us);
    expect(opens).toEqual([...opens].sort((a, b) => a - b));
    expect(opens[opens.length >> 1]).toBeGreaterThan(160_000);
    expect(h.tele.scan.mismatch).toBe(false);
  });

  it("refuses a snake whose batches cannot clear the readout even alternating", async () => {
    const h = await harness({ state: { scan_mode: "zigzag", zigzag_batch_rows: 1 } });
    h.triple.leases.L.camera.features.SensorReadoutTime = "50000";
    expect(await h.call("startScan")).toBe(false);
    expect(h.tele.scan_blocked).toMatchObject({ kind: "readout", text: "L readout" });
  });
});

describe("sawtooth + schedule phase", () => {
  const LR = ["R"];

  it("wraps and persists phase in [0, 2π)", async () => {
    const h = await harness();
    await h.setState("scan_phase", 9);
    expect(h.session.state.scan_phase).toBe(9 - 2 * Math.PI);
    await h.setState("scan_phase", -1);
    expect(h.session.state.scan_phase).toBe(2 * Math.PI - 1);
    await h.setState("scan_phase", 2 * Math.PI);
    expect(h.session.state.scan_phase).toBe(0);
    await h.saved();
    expect((ctl.preferences.scan_profiles as any).L.scan_phase).toBe(0);
  });
});

describe("rectification", () => {
  const nominalH = (side: "L" | "R", center: Point2d) => {
    const a = scanAngles(center, { x: 0, y: 0 }, BASELINE, Infinity, 0);
    return Array.from(side === "L" ? conv.A2H.L(a.l) : conv.A2H.R(a.r));
  };
  const readerShm = () =>
    ctl.workers.filter(w=>w.init.meterName?.includes("/chip-decoder/")).flatMap(w=>w.init.pipes.map(p=>p.shmName));
  const RECT = { L: "camera/SL/undistort", R: "camera/SR/undistort" };

  it("default on: one homography pipe per eye, ONE nominal H per side, re-pushed when the center pose moves", async () => {
    const h = await harness({ state: { decoder_eyes: { L: { enabled: true, view: "off" }, R: { enabled: true, view: "off" } } } });
    expect(h.session.state.rectify).toBe(true);
    expect([RECT.L, RECT.R].map(inputsOf)).toEqual([["camera/SL/convert"], ["camera/SR/convert"]]);
    expect(h.state.rectifyPipes).toEqual(RECT);
    expect(ctl.hPushes.map((p) => p.id)).toEqual([RECT.L, RECT.R]);
    expect(ctl.hPushes[0]!.hostNs).toBe(ctl.hostNs);
    expect(ctl.hPushes[0]!.h).toEqual(nominalH("L", { x: 0, y: 0 }));
    expect(ctl.hPushes[1]!.h).toEqual(nominalH("R", { x: 0, y: 0 }));
    // The reader reads what the views show.
    expect(readerShm()).toEqual([`/fv.${RECT.L}`, `/fv.${RECT.R}`]);
    // A pattern-shape edit leaves the nominal pose where it was.
    await h.setState("scan_amp", 0.9);
    expect(ctl.hPushes).toHaveLength(2);
    // A steer moves it: re-pushed from the new center.
    await h.call("steer", { x: 20, y: -10 });
    await h.tick();
    expect(ctl.hPushes).toHaveLength(4);
    expect(ctl.hPushes[2]!.h).toEqual(nominalH("L", { x: 0.02, y: -0.01 }));
    expect(ctl.hPushes[3]!.h).toEqual(nominalH("R", { x: 0.02, y: -0.01 }));
    // So does a verge.
    await h.setState("verge", 0.01);
    expect(ctl.hPushes).toHaveLength(6);
  });

  it("uncalibrated: no rectify pipes, nothing pushed", async () => {
    const h = await harness({ calibrated: false });
    expect(ctl.started.filter(id => id.endsWith("/undistort"))).toEqual([]);
    expect(ctl.hPushes).toHaveLength(0);
    expect(h.session.state.rectifyPipes).toEqual({ L: null, R: null });
  });

  it("toggle off retires consumers first (views, then the reader); on again rebuilds", async () => {
    const h = await harness({ state: { decoder_eyes: { L: { enabled: true, view: "off" }, R: { enabled: true, view: "off" } } } });
    const seen: Array<{ ids: string[]; views: unknown; reader: boolean }> = [];
    ctl.ending = (ids) => void seen.push({
      ids,
      views: { ...h.session.state.rectifyPipes },
      reader: ctl.workers.some((w) => w.init.pipes.some((p) => ids.some((id) => p.shmName === `/fv.${id}`))),
    });
    await h.setState("rectify", false);
    await settle();
    expect(seen).toEqual([{ ids: [RECT.L, RECT.R], views: { L: null, R: null }, reader: false }]);
    expect(h.state.rectifyPipes).toEqual({ L: null, R: null });
    expect(readerShm()).toEqual([
      "/fv.camera/SL/convert",
      "/fv.camera/SR/convert",
    ]);
    await h.setState("rectify", true);
    await settle();
    expect(h.state.rectifyPipes).toEqual(RECT);
    expect(ctl.hPushes).toHaveLength(4); // a fresh pipe gets its H again
    expect(readerShm()).toEqual([`/fv.${RECT.L}`, `/fv.${RECT.R}`]);
  });

  it("a rectify node that does not start leaves the readers on the pictures as they are", async () => {
    const h = await harness({ state: { decoder_eyes: { L: { enabled: true, view: "off" }, R: { enabled: true, view: "off" } } } });
    await h.setState("rectify", false);
    ctl.refusedNode = RECT.R;
    await h.setState("rectify", true);
    await settle();
    expect(ctl.reports).toEqual([expect.stringContaining("rectification unavailable")]);
    expect(h.state.rectifyPipes).toEqual({ L: null, R: null });
    expect(readerShm()).toEqual(["/fv.camera/SL/convert", "/fv.camera/SR/convert"]);
  });

  it("teardown ends the graph after its readers and leaves no node", async () => {
    const h = await harness({ state: { decoder_eyes: { L: { enabled: true, view: "off" }, R: { enabled: true, view: "off" } } } });
    ctl.ending = () => void expect(ctl.workers).toEqual([]);
    h.session.releaseResources();
    await settle(30);
    expect(ctl.ended).toEqual(expect.arrayContaining([RECT.L, RECT.R, "camera/SC/undistort", "camera/SL"]));
    expect(graphReport()).toEqual([]);
    expect(h.session.state.rectifyPipes).toEqual({ L: null, R: null });
  });
});

describe("gain profiles, persistence and drag release", () => {
  it("loads the saved preference document and writes every key back unchanged", async () => {
    const saved = JSON.parse(await readFile(join(__dirname, "fixtures/mirror-link-preferences.json"), "utf8"));
    ctl.preferences = structuredClone(saved);
    const h = await harness({ configureCameras: (cams) => {
      for (const cam of Object.values(cams)) Object.assign(cam, { gain_range: { min: 0, max: 48 } });
    } });
    expect(h.session.state.scan_profiles).toEqual(saved.scan_profiles);
    expect(h.session.state.display_profiles).toEqual(saved.display_profiles);
    await h.saved();
    expect(ctl.preferences).toEqual(saved);
  });

  it("uses independent preview and per-pattern gains across start, mode change, stop, and exit", async () => {
    const h = await harness();
    await h.setState("preview_gain", 5);
    await h.setState("scan_gains", { ellipse: 11, zigzag: 17, sawtooth: 8 });
    await vi.advanceTimersByTimeAsync(200);
    const cam = h.triple.leases.L.camera;
    expect(cam.gain).toBe(5);
    expect(h.session.state.gain).toBe(5);
    await h.call("startScan");
    expect(cam.gain).toBe(11);
    await h.setState("preview_gain", 7);
    expect(cam.gain).toBe(11);
    await h.setState("scan_mode", "zigzag");
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(cam.gain).toBe(17);
    await h.call("stopScan");
    expect(cam.gain).toBe(7);
    expect(h.session.state.gain).toBe(7);
    h.session.releaseResources();
    await h.session.drained();
    expect(cam.gain).toBe(3);
    await h.saved();
    expect(ctl.preferences).toMatchObject({
      scan_profiles: { L: { scan_mode: "zigzag" } },
      display_profiles: { L: { preview_gain: 7, scan_gains: { ellipse: 11, zigzag: 17, sawtooth: 8 } } },
    });
  });

  it("restores the preview gain override and the leases as soon as activation fails after it", async () => {
    ctl.preferences = { display_profiles: savedDisplay({ preview_gain: 7 }) };
    const gains: number[] = [];
    const h = await harness({
      graphError: new Error("ring allocation failed"),
      configureCameras: ({ L }) => {
        let gain = L.gain;
        Object.defineProperty(L, "gain", { get: () => gain, set: (next: number) => gains.push(gain = next) });
      },
    });
    await settle(30);
    expect(gains).toContain(7);
    expect(h.triple.leases.L.camera.gain).toBe(3);
    expect(h.triple.leases.R.camera.gain).toBe(3);
    expect(h.triple.leases.L.release).toHaveBeenCalledOnce();
    h.session.releaseResources();
    await h.session.drained();
    expect(h.triple.leases.L.release).toHaveBeenCalledOnce();
    expect(ctl.motion.released).toBe(ctl.motion.acquired);
  });

  it("restores preview gain on a refused scan start and on an unexpected run end", async () => {
    const h = await harness();
    await h.setState("preview_gain", 6);
    await h.setState("scan_gains", { ellipse: 18, zigzag: 9, sawtooth: 12 });
    ctl.motion.refuse = () => "Range";
    expect(await h.call("startScan")).toBe(false);
    expect(h.triple.leases.L.camera.gain).toBe(6);
    ctl.motion.refuse = null;
    await h.call("startScan");
    expect(h.triple.leases.L.camera.gain).toBe(18);
    await h.call("stopScan");
    await settle(30);
    expect(h.triple.leases.L.camera.gain).toBe(6);
  });

  it("hydrates remembered mode and gains in a new session without restoring scan intent", async () => {
    ctl.preferences = {
      scan_profiles: savedProfiles({ scan_mode: "sawtooth" }),
      display_profiles: savedDisplay({ preview_gain: 4, scan_gains: { ellipse: 10, zigzag: 12, sawtooth: 14 } }),
    };
    const h = await harness();
    expect(h.session.state.scan_mode).toBe("sawtooth");
    expect(h.session.state.scan_axis_deg).toBe(0);
    expect(h.triple.leases.L.camera.gain).toBe(4);
    expect(h.tele.scan).toBeNull();
    await h.call("startScan");
    expect(h.triple.leases.L.camera.gain).toBe(14);
    expect(h.lastScan("L")!.program.shape).toMatchObject({ kind: "raster", rows: 1, ampYRad: 0 });
  });

  it("drag release engages vergence once while idle, and never while scanning or starting", async () => {
    const h = await harness();
    await h.call("steer", { x: 30, y: 20 });
    expect(await h.call("finishSteer")).toBe(true);
    expect(h.session.state.auto_vergence).toBe(true);
    const workerCount = ctl.workers.length;
    expect(await h.call("finishSteer")).toBe(true);
    expect(ctl.workers.length).toBe(workerCount);
    await h.call("stopVergence");
    const g = gate();
    ctl.openGate = g.p;
    const start = h.call("startScan");
    await settle();
    expect(await h.call("finishSteer")).toBe(false);
    g.open();
    await start;
    expect(await h.call("finishSteer")).toBe(false);
    expect(h.session.state.auto_vergence).toBe(false);
  });

  it("a queued drag release is cancelled by explicit stop or lease teardown", async () => {
    const h = await harness();
    const g = gate();
    const reconfigure = vi.fn(async (fn: () => void) => {
      await g.p;
      fn();
    });
    h.triple.leases.L.reconfigure = reconfigure;
    const gain = h.setState("preview_gain", 10);
    await settle();
    expect(reconfigure).toHaveBeenCalled();
    const release = h.call("finishSteer");
    await settle();
    const stop = h.call("stopVergence");
    await settle();
    g.open();
    await Promise.all([gain, release, stop]);
    expect(await release).toBe(false);
    expect(h.session.state.auto_vergence).toBe(false);
    h.session.releaseResources();
    await h.session.drained();
    expect(await h.call("finishSteer")).toBe(false);
  });

});

describe("FoV-derived amplitude", () => {
  it("derives Zigzag X/Y separately and persists only actual overrides as manual", async () => {
    const h = await harness({ optical: { focalY: 120, L: 2, R: 3 } });
    const halfSpan = (pixels: number, focal: number) => 0.4 * 2 * Math.atan(pixels / (2 * focal)) * 180 / Math.PI;
    expect(h.state.zigzag_amp_x).toBeCloseTo(halfSpan(64, 360));
    expect(h.state.zigzag_amp_y).toBeCloseTo(halfSpan(48, 360));
    await h.setState("scan_synced", false);
    await h.setState("scan_profiles", {
      ...h.state.scan_profiles,
      R: { ...h.state.scan_profiles.R, zigzag_amp_x: 1.7 },
    });
    await h.saved();
    expect(ctl.preferences.zigzag_amp_manual).toEqual({
      L: { zigzag_amp_x: false, zigzag_amp_y: false },
      R: { zigzag_amp_x: true, zigzag_amp_y: false },
    });
    h.session.releaseResources();
    await h.session.drained();

    const next = await harness({ optical: { focalY: 240, L: 2, R: 3 } });
    expect(next.state.scan_profiles.L.zigzag_amp_x).toBeCloseTo(halfSpan(64, 480));
    expect(next.state.scan_profiles.R.zigzag_amp_x).toBe(1.7);
    expect(next.state.scan_profiles.R.zigzag_amp_y).toBeCloseTo(halfSpan(48, 720));
    await next.call("resetZigzagAmplitude", { side: "R", axis: 0 });
    expect(next.state.scan_profiles.R.zigzag_amp_x).toBeCloseTo(halfSpan(64, 720));
    await h.saved();
    expect(ctl.preferences.zigzag_amp_manual.R.zigzag_amp_x).toBe(false);
    next.session.releaseResources();
    await next.session.drained();

    const reset = await harness({ optical: { focalY: 120, L: 2, R: 3 } });
    expect(reset.state.scan_profiles.R.zigzag_amp_x).toBeCloseTo(halfSpan(64, 360));

  });

  it("derives the missing eye lens FoVs from the wide intrinsic and each calibrated magnification", async () => {
    const h=await harness({optical:{focalY:120,L:2,R:3}});
    expect(h.tele.scan_amp_max).toBe(23);expect(h.tele.scan_amp_default).toBe(3);
    expect(h.state.scan_amp).toBe(3);expect(h.state.scan_profiles.R.scan_amp).toBe(3);
    await h.setState("verge",.8);await h.setState("shift",.02);await h.call("steer",{x:20,y:-15});
    expect(h.tele.scan_amp_max).toBe(23);expect(h.tele.scan_amp_default).toBe(3);
  });
  it("prefers a standalone intrinsic for one eye while deriving the other", async () => {
    ctl.intrinsicFov={SL:13*Math.PI/180};
    const h=await harness({optical:{focalY:120,L:2,R:3}});
    expect(h.tele.scan_amp_max).toBe(26);expect(h.tele.scan_amp_default).toBe(3);
  });
  it("uses an explicit optical override but never assumes unmeasured unit zoom", async () => {
    const h=await harness({optical:{focalY:120,L:null,R:null,override:2}});
    expect(h.tele.scan_amp_max).toBe(23);
    h.session.releaseResources();await h.session.drained();
    ctl.preferences={};
    const unknown=await harness({optical:{focalY:120,L:null,R:null}});
    expect(unknown.tele.scan_amp_max).toBe(2);expect(unknown.tele.scan_amp_default).toBe(.5);
  });
  it("preserves saved per-eye manual amplitudes when the FoV range expands", async () => {
    ctl.preferences={scan_synced:false,scan_amp_manual:true,scan_profiles:{L:{scan_amp:1.66},R:{scan_amp:2}}};
    const h=await harness({optical:{focalY:120,L:2,R:3}});
    expect(h.tele.scan_amp_max).toBe(23);expect(h.tele.scan_amp_default).toBe(3);
    expect(h.state.scan_amp).toBe(1.66);expect(h.state.scan_profiles.L.scan_amp).toBe(1.66);expect(h.state.scan_profiles.R.scan_amp).toBe(2);
    expect(h.tele.scan).toBeNull();expect(ctl.motion.scans).toHaveLength(0);
  });
  it("keeps automatic defaults automatic across saved profiles and detects an actual right-eye amplitude edit", async () => {
    const h=await harness({optical:{focalY:120,L:2,R:3}});
    await h.setState("scan_synced",false);
    await h.setState("scan_profiles",{...h.state.scan_profiles,R:{...h.state.scan_profiles.R,scan_hz:70}});
    await h.saved();
    expect(ctl.preferences.scan_amp_manual).toBe(false);
    h.session.releaseResources();await h.session.drained();
    const next=await harness({optical:{focalY:240,L:2,R:3}});
    expect(next.state.scan_profiles.L.scan_amp).toBe(1.5);expect(next.state.scan_profiles.R.scan_amp).toBe(1.5);
    await next.setState("scan_profiles",{...next.state.scan_profiles,R:{...next.state.scan_profiles.R,scan_amp:4}});
    await h.saved();
    expect(ctl.preferences.scan_amp_manual).toBe(true);
    next.session.releaseResources();await next.session.drained();
    const restored=await harness({optical:{focalY:120,L:2,R:3}});
    expect(restored.state.scan_profiles.L.scan_amp).toBe(1.5);expect(restored.state.scan_profiles.R.scan_amp).toBe(4);
  });

  it("uses smaller L/R intrinsic vertical FoV; changing distance, steering, and redraw do not change it", async () => {
    ctl.intrinsicFov = { SL: (13 * Math.PI) / 180, SR: (11 * Math.PI) / 180 };
    const h = await harness();
    expect(h.session.state.scan_amp).toBe(4.5);
    expect(h.tele.scan_amp_default).toBe(4.5);
    expect(h.tele.scan_amp_max).toBe(26);
    await h.setState("verge", 0.8);
    await h.setState("shift", 0.02);
    await h.call("steer", { x: 20, y: -15 });
    await h.tick();
    expect(h.session.state.scan_amp).toBe(4.5);
    await h.saved();
    expect(ctl.preferences.scan_amp_manual).toBe(false);
    await h.setState("scan_amp", 0.7);
    await h.call("steer", { x: -10, y: 10 });
    expect(h.session.state.scan_amp).toBe(0.7);
    await h.saved();
    expect(ctl.preferences).toMatchObject({ scan_amp_manual: true, scan_profiles: { L: { scan_amp: 0.7 } } });
  });

  it("accepts amplitudes above the default and clamps edits to the rounded FoV limit", async () => {
    ctl.intrinsicFov = { SL: (13.2 * Math.PI) / 180, SR: (11 * Math.PI) / 180 };
    const h = await harness();
    expect(h.tele.scan_amp_max).toBe(27);
    await h.setState("scan_amp", 25);
    expect(h.session.state.scan_amp).toBe(25);
    await h.setState("scan_amp", 30);
    expect(h.session.state.scan_amp).toBe(27);
    await h.saved();
    expect((ctl.preferences.scan_profiles as any).L.scan_amp).toBe(27);
  });
});

describe("automatic vergence timeout", () => {
  it("stops the actual automatic loop after the default two seconds and holds its final pose", async () => {
    const h = await harness();
    await h.call("steer", { x: 20, y: 15 });
    expect(await h.call("finishSteer")).toBe(true);
    expect(matches()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(h.session.state.auto_vergence).toBe(true);
    const held = { verge: h.session.state.verge, shift: h.session.state.shift };
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.session.state.auto_vergence).toBe(false);
    expect(h.tele.vergence_status).toBe("off");
    expect(h.tele.vergence_blocked).toBeNull();
    expect(matches()).toHaveLength(0);
    expect({
      verge: h.session.state.verge,
      shift: h.session.state.shift,
    }).toEqual(held);
    expect(ctl.reports.filter((r) => /timeout|timed out/i.test(r))).toEqual([]);
  });

  it("uses a remembered custom duration on the next automatic release, without changing the current deadline", async () => {
    ctl.preferences = { auto_vergence_timeout_s: 0.5 };
    const h = await harness();
    expect(h.session.state.auto_vergence_timeout_s).toBe(0.5);
    await h.call("finishSteer");
    await h.setState("auto_vergence_timeout_s", 1.5);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.session.state.auto_vergence).toBe(false);
    await h.saved();
    expect(ctl.preferences.auto_vergence_timeout_s).toBe(1.5);
    await h.call("steer", { x: 25, y: 15 });
    await h.call("finishSteer");
    await vi.advanceTimersByTimeAsync(1499);
    expect(h.session.state.auto_vergence).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.session.state.auto_vergence).toBe(false);
    await h.setState("auto_vergence_timeout_s", 0);
    expect(h.session.state.auto_vergence_timeout_s).toBe(0.1);
    await h.setState("auto_vergence_timeout_s", Infinity);
    expect(h.session.state.auto_vergence_timeout_s).toBe(2);
  });

  it("a new target gets a new automatic deadline; duplicate release does not extend it", async () => {
    const h = await harness();
    await h.call("finishSteer");
    await vi.advanceTimersByTimeAsync(1000);
    await h.call("steer", { x: 25, y: 15 });
    await h.call("finishSteer");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.session.state.auto_vergence).toBe(true);
    await h.call("finishSteer");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.session.state.auto_vergence).toBe(false);
    expect(matches()).toHaveLength(0);
  });

  it("manual engagement stays continuous, including a manually owned loop followed by a drag release", async () => {
    const h = await harness();
    await h.call("finishSteer");
    await vi.advanceTimersByTimeAsync(1000);
    await h.call("startVergence");
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.session.state.auto_vergence).toBe(true);
    await h.call("steer", { x: 25, y: 15 });
    await h.call("finishSteer");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.session.state.auto_vergence).toBe(true);
    expect(matches()).toHaveLength(2);
    const told: unknown[] = [];
    ctl.settings!(change => { if ("set" in change) told.push([change.by, change.set]); });
    told.length = 0;
    await h.call("stopVergence");
    expect(matches()).toHaveLength(0);
    const { verge, shift } = h.session.state;
    expect(told).toEqual([{ verge }, { shift }, { auto_vergence: false }].map(set => ["session", set]));
  });

  it("manual start supersedes an expiry already queued behind a camera operation", async () => {
    const h = await harness();
    await h.call("finishSteer");
    const g = gate();
    h.triple.leases.L.reconfigure = async (fn) => {
      await g.p;
      fn();
    };
    await h.setState("preview_gain", 10);
    await vi.advanceTimersByTimeAsync(2000);
    const manual = h.call("startVergence");
    await settle();
    g.open();
    await manual;
    expect(h.session.state.auto_vergence).toBe(true);
    expect(matches()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.session.state.auto_vergence).toBe(true);
    await h.call("stopVergence");
  });

  it("explicit early stop and teardown cancel old timers; scan start ends only automatic ownership", async () => {
    const h = await harness();
    await h.call("finishSteer");
    await vi.advanceTimersByTimeAsync(500);
    await h.call("stopVergence");
    expect(matches()).toHaveLength(0);
    await h.call("startVergence");
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.session.state.auto_vergence).toBe(true);
    await h.call("startScan");
    expect(h.session.state.auto_vergence).toBe(true); // manual scan pause survives
    await h.call("stopScan");
    await h.call("stopVergence");
    await h.call("steer", { x: 5, y: 15 });
    await h.call("finishSteer");
    await h.call("startScan");
    expect(h.session.state.auto_vergence).toBe(false);
    expect(matches()).toHaveLength(0);
    await h.call("stopScan");
    await h.call("finishSteer");
    h.session.releaseResources();
    await h.session.drained();
    expect(matches()).toHaveLength(0);
  });
});


describe("independent scan profiles", () => {
  it("reads each fovea's rate limit after arming and names a camera too slow for the scan", async () => {
    const h = await harness({ maxFps: 0.49 });
    expect(h.tele.scan_max_hz).toEqual({ L: null, R: null });
    expect(await h.call("startScan")).toBe(false);
    expect(h.tele.scan_blocked).toMatchObject({ kind: "cameraRate", text: "L camera rate" });
    expect(h.tele.scan_max_hz).toEqual({ L: 0.49, R: 0.49 });
    expect(h.triple.leases.L.camera.features.TriggerMode).toBe("Off");
  });

  it("defaults to synchronized 50.00 Hz and remembers frequency to hundredths", async () => {
    expect(mirrorLink.state.scan_hz).toBe(50);
    expect(mirrorLink.state.scan_synced).toBe(true);
    ctl.preferences = { scan_profiles: savedProfiles({ scan_hz: 37.1234567 }) };
    const h=await harness();
    expect(h.session.state.scan_hz).toBe(37.12);
    await h.setState("scan_hz",42.9876543);
    expect(h.session.state.scan_hz).toBe(42.99);
    await h.saved();
    expect((ctl.preferences.scan_profiles as any).L.scan_hz).toBe(42.99);
  });
  it("splits by copying the current shared profile, persists independent settings and rejoins from Left", async () => {
    const h=await harness({maxFps:80,state:{scan_mode:"sawtooth",scan_hz:22.2,scan_phase:1.2,scan_amp:0.7}});
    await h.setState("scan_synced",false);
    const profiles=structuredClone(h.session.state.scan_profiles);
    expect(profiles.L.scan_hz).toBe(22.2);
    expect(profiles.R).toEqual(profiles.L);
    profiles.L.scan_hz=31.2345;profiles.L.scan_phase=2.1;
    profiles.R.scan_mode="sawtooth";profiles.R.scan_hz=67.8;
    await h.setState("scan_profiles",profiles);
    expect(h.session.state.scan_profiles.L.scan_hz).toBe(31.23);
    expect(h.session.state.scan_profiles.R.scan_mode).toBe("sawtooth");
    await h.saved();
    expect((ctl.preferences.scan_profiles as any).R.scan_hz).toBe(67.8);
    await h.setState("scan_synced",true);
    expect(h.session.state.scan_hz).toBe(31.23);
    expect(h.session.state.scan_phase).toBe(2.1);
    expect(h.session.state.scan_mode).toBe("sawtooth");
  });
  it("uses each eye's Timed fallback and readout limits independently", async () => {
    const h=await harness({maxFps:500});
    h.triple.leases.L.camera.modes.splice(0,2,"Timed");
    h.triple.leases.L.camera.features.SensorReadoutTime="110000";
    h.triple.leases.R.camera.features.SensorReadoutTime="1000";
    await h.setState("scan_synced",false);
    const profiles=structuredClone(h.session.state.scan_profiles);
    profiles.L.scan_hz=20;
    profiles.R.scan_hz=40;
    await h.setState("scan_profiles",profiles);
    expect(await h.call("startScan")).toBe(true);
    expect(h.tele.scan_eyes.L.exposure_mode).toBe("Timed");
    expect(h.tele.scan_eyes.R.exposure_mode).toBe("TriggerWidth");
    expect(h.tele.scan_eyes.L.exposure_us.L).toBe(50000);
    expect(h.tele.scan_eyes.L.mismatch_reason).toContain("sensor readout");
    expect(h.tele.scan_eyes.R.mismatch).toBe(false);
    await h.tick(40);
    const pulses = (eye: string) => new Set(ctl.motion.exposes.filter(e => e.cameras[0] === eye).map(e => e.pulseUs));
    expect(pulses("L")).toEqual(new Set([50000]));
    expect(pulses("R")).toEqual(new Set([25000]));
  });
});


describe("independent per-eye chip decoders",()=>{
  const decoders=()=>ctl.workers.filter(w=>w.init.meterName?.includes("/chip-decoder/"));
  it("restores the linear decoder per eye and rejects old results after changing algorithms", async () => {
    ctl.preferences = { scan_profiles: savedProfiles({ scan_mode: "sawtooth" }), linear_algorithms: { L: "original", R: "invalid" } };
    const h = await harness({ state: { decoder_eyes: {
      L: { enabled: true, view: "off" }, R: { enabled: true, view: "off" },
    } } });
    await h.call("startScan");
    const left = decoders().find(w => w.init.pipes[0].role === "L")!;
    const right = decoders().find(w => w.init.pipes[0].role === "R")!;
    expect(left.params!.roles.L.algorithm).toBe("original");
    expect(right.params!.roles.R.algorithm).toBe("adaptive");
    const peer = right.params!.roles.R.profileRevision;
    const source = { role: "L", seq: 1, width: 80, height: 60, scanMode: "sawtooth",
      profileRevision: left.params!.roles.L.profileRevision };
    const publish = () => left.result!({ kind: "result", frames: [],
      values: { L: { ok: false, circle: null, source } } });
    publish();
    await settle();
    expect(h.tele.ring.L?.source.seq).toBe(1);
    await h.setState("decoder_eyes", {
      ...h.session.state.decoder_eyes, L: { enabled: true, view: "off", algorithm: "adaptive" },
    });
    publish();
    await settle();
    expect(h.tele.ring.L).toBeNull();
    expect(left.params!.roles.L.algorithm).toBe("adaptive");
    expect(right.params!.roles.R.profileRevision).toBe(peer);
    await h.saved();
    expect(ctl.preferences.linear_algorithms).toEqual({ L: "adaptive", R: "adaptive" });
    expect(ctl.preferences).not.toHaveProperty("decoder_eyes");
    h.session.releaseResources();
    await h.session.drained();
  });

  it("opts into packet decoding only on the eye showing Segments and clears stale text on exit", async () => {
    const h = await harness({ state: { decoder_eyes: {
      L: { enabled: true, view: "segments" }, R: { enabled: true, view: "binary" },
    } } });
    await h.call("startScan");
    const left = decoders().find(w => w.init.pipes[0].role === "L")!;
    const right = decoders().find(w => w.init.pipes[0].role === "R")!;
    expect(left.params!.roles.L.packetPlugin).toBe("mirror-link");
    expect(right.params!.roles.R.packetPlugin).toBeUndefined();
    const source = { role: "L", seq: 1, width: 80, height: 60, scanMode: "ring",
      profileRevision: left.params!.roles.L.profileRevision };
    const publish = () => left.result!({ kind: "result", frames: [],
      values: { L: { ok: true, text: "Hello", circle: null, source } } });
    publish();
    await settle();
    expect(h.tele.ring.L?.text).toBe("Hello");
    await h.setState("decoder_eyes", { L: { enabled: true, view: "polar" }, R: { enabled: true, view: "binary" } });
    expect(left.params!.roles.L.packetPlugin).toBeUndefined();
    publish();
    await settle();
    expect(h.tele.ring.L).toBeNull();
    h.session.releaseResources();
    await h.session.drained();
  });
  it("owns singleton role/pipe graph rows and disabling/re-enabling one eye preserves its peer worker and revision",async()=>{
    const h=await harness({state:{decoder_eyes:{L:{enabled:true,view:"off"},R:{enabled:true,view:"off"}}}});
    expect(decoders().map(w=>w.init.meterName)).toEqual(["win/mirror-link/chip-decoder/L","win/mirror-link/chip-decoder/R"]);
    expect(decoders().map(w=>w.init.pipes.map(p=>p.role))).toEqual([["L"],["R"]]);
    expect(readerRows()).toHaveLength(2);
    await h.call("startScan");
    const peer=decoders().find(w=>w.init.pipes[0].role==="R")!;
    const revision=peer.params!.roles.R.profileRevision;
    await h.setState("decoder_eyes",{L:{enabled:false,view:"off"},R:{enabled:true,view:"off"}});
    expect(decoders()).toEqual([peer]);
    expect(peer.params!.roles.R.profileRevision).toBe(revision);
    await h.setState("decoder_eyes",{L:{enabled:true,view:"off"},R:{enabled:true,view:"off"}});
    expect(decoders()).toHaveLength(2);
    expect(decoders().find(w=>w.init.pipes[0].role==="R")).toBe(peer);
    h.session.releaseResources();await h.session.drained();
    expect(decoders()).toHaveLength(0);
    expect(readerRows()).toHaveLength(0);
  });
  it("rolls back the first eye and both graph rows when the second eye fails during activation",async()=>{
    const h=await harness({decoderSpawnFailure:"R",state:{rectify:false,display_profiles:savedDisplay({rectify:false}),decoder_eyes:{L:{enabled:true,view:"off"},R:{enabled:true,view:"off"}}}});
    await settle(40);
    expect(decoders()).toHaveLength(0);
    expect(readerRows()).toHaveLength(0);
    h.session.releaseResources();await h.session.drained();
    expect(decoders()).toHaveLength(0);
  });
  it("routes raw alternating exposures to adaptive Pixels and preview differences to Original", async () => {
    const h = await harness({ state: {
      scan_mode: "sawtooth",
      rectify: false,
      display_profiles: savedDisplay({ rectify: false }),
      decoder_eyes: { L: { enabled: true, view: "off" }, R: { enabled: true, kind: "checker", view: "off" } },
    } });
    await h.call("startScan");
    expect(ctl.started.filter(id => id.includes("/alternating/"))).toEqual([]);
    const profiles = structuredClone(h.session.state.scan_profiles);
    profiles.L.alternating = true;
    await h.setState("scan_profiles", profiles);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    const { L, R } = h.session.state.scanPipes;
    expect(L).toContain("/alternating/");
    expect(R).toContain("/alternating/");
    expect(inputsOf(L)).toEqual(["camera/SL/convert"]);
    const left = decoders().find(worker => worker.init.pipes[0].role === "L");
    const checker = ctl.workers.find(worker => worker.init.meterName === "win/mirror-link/checker-decoder/R");
    expect(left?.init.pipes[0].shmName).toBe("/fv.camera/SL/convert");
    expect(left?.params?.roles.L.alternating).toBe(true);
    expect(left?.params?.roles.L.alternatingPeriodNs).toBeGreaterThan(0);
    await h.setState("decoder_eyes", {
      ...h.session.state.decoder_eyes, L: { enabled: true, view: "off", algorithm: "original" },
    });
    const original = decoders().find(worker => worker.init.pipes[0].role === "L");
    expect(original?.init.pipes[0].shmName).toBe(`/fv.${L}`);
    expect(original?.params?.roles.L.alternatingPeriodNs).toBeUndefined();
    expect(checker?.init.pipes[0].shmName).toBe("/fv.camera/SR/convert");
    await h.call("stopScan");
    expect(h.session.state.scanPipes).toEqual({ L: null, R: null });
    expect(ctl.ended).toEqual(expect.arrayContaining([L, R]));
    expect(decoders().find(worker => worker.init.pipes[0].role === "L")?.init.pipes[0].shmName)
      .toBe("/fv.camera/SL/convert");
    h.session.releaseResources();
    await h.session.drained();
  });
  it("routes results only from their owning worker and revises just the changed eye",async()=>{
    const h=await harness({state:{rectify:false,decoder_eyes:{L:{enabled:true,view:"off"},R:{enabled:true,view:"off"}}}});
    await h.call("startScan");
    const left=decoders().find(w=>w.init.pipes[0].role==="L")!,right=decoders().find(w=>w.init.pipes[0].role==="R")!;
    const originalRevision = left.params!.roles.L.profileRevision;
    const result=(side:"L"|"R",worker:typeof left)=>({ok:false,circle:null,source:{role:side,seq:8,width:80,height:60,scanMode:"ring",profileRevision:worker.params!.roles[side].profileRevision}});
    left.result!({kind:"result",frames:[],values:{L:result("L",left),R:result("R",right)}});
    await settle();
    expect(h.tele.ring.L?.source.role).toBe("L");expect(h.tele.ring.R).toBeNull();
    right.result!({kind:"result",frames:[],values:{R:result("R",right)}});await settle();
    expect(h.tele.ring.R?.source.role).toBe("R");
    await h.setState("scan_synced",false);
    await vi.advanceTimersByTimeAsync(200);
    await h.setState("scan_profiles",{...h.session.state.scan_profiles,L:{...h.session.state.scan_profiles.L,scan_mode:"sawtooth"}});
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(decoders().find(w=>w.init.pipes[0].role==="R")).toBe(right);
    const updatedLeft = decoders().find(w=>w.init.pipes[0].role==="L")!;
    expect(updatedLeft.params!.roles.L.profileRevision).not.toBe(originalRevision);
  });
});


describe("linked eye controls", () => {
  it("relinks from the most recently edited side with phase, windows, and scope timing intact", async () => {
    const h = await harness();
    await h.call("setScanLinked", { linked: false, source: "L" });
    const edited = structuredClone(h.session.state.scan_profiles);
    Object.assign(edited.R, {
      scan_mode: "sawtooth",
      scan_phase: 1.7,
      saw_window: [0.12, 0.68],
    });
    await h.setState("scan_profiles", edited);
    const right = structuredClone(h.session.state.scan_profiles.R);
    expect(h.session.state.scan_profiles.L).not.toEqual(right);
    await h.call("setScanLinked", { linked: true, source: "R" });
    expect(h.session.state.scan_profiles).toEqual({ L: right, R: right });
    expect(h.session.state.scan_phase).toBe(1.7);
    await h.saved();
    expect(ctl.preferences.scan_profiles).toEqual({ L: right, R: right });
  });

  it("defaults gain/display linking separately and copies the last edited complete profile", async () => {
    const h = await harness();
    expect(h.session.state.display_synced).toBe(true);
    await h.call("setDisplayLinked", { linked: false, source: "L" });
    await h.call("patchDisplayProfile", { side: "R", patch: {
      output_invert: true, rectify: false, preview_gain: 7.5, scan_gains: { sawtooth: 11 },
    } });
    await settle(20);
    expect(h.session.state.scan_synced).toBe(true);
    expect(h.session.state.display_profiles.L.output_invert).toBe(false);
    expect(h.session.state.display_profiles.R.output_invert).toBe(true);
    expect(h.session.state.rectifyPipes).toEqual({ L: "camera/SL/undistort", R: null });
    expect(h.triple.leases.L.camera.gain).toBe(3);
    expect(h.triple.leases.R.camera.gain).toBe(7.5);
    const right = structuredClone(h.session.state.display_profiles.R);
    await h.call("setDisplayLinked", { linked: true, source: "R" });
    await settle(20);
    expect(h.session.state.display_profiles).toEqual({ L: right, R: right });
    expect(h.session.state.rectifyPipes).toEqual({ L: null, R: null });
    expect(h.triple.leases.L.camera.gain).toBe(7.5);
    await h.saved();
    expect(ctl.preferences.display_profiles).toEqual({ L: right, R: right });
    expect(ctl.preferences.display_synced).toBe(true);
  });
});

describe("checker capture session", () => {
  /** A displayed frame of one pixel, with the metadata a ring read has. */
  const snapshotPipeFrame = (intensity: number, seq: number): PreviewCaptureFrame => {
    const { tCapture, deviceTimestamp, systemTimestamp } = pipeReadFrameFields({
      seq: BigInt(seq), gen: 1, retries: 0, width: 1, height: 1,
      meta: { deviceTimestamp: 9007199254741097n, systemTimestamp: 18014398509482179n },
    });
    return snapshotPreviewFrame({ data: Uint8Array.of(intensity, 34, 56, 255).buffer, shape: [1, 1], channels: 4,
      meta: { tCapture, deviceTimestamp, systemTimestamp, seq } });
  };

  it("freezes both displayed frames, updates one side, and saves unchanged pixels after the scan stops", async () => {
    const h = await harness({ state: {
      scan_mode: "sawtooth",
      decoder_eyes: { L: { enabled: true, kind: "checker", view: "off" }, R: { enabled: true, kind: "pixels", view: "off" } },
    } });
    const path = await mkdtemp(join(tmpdir(), "decoder-inspection-test-"));
    const describe = vi.fn(() => ({ pattern: describe.mock.calls.length }));
    h.session.connectors = fakeConnectors({ strip: { describe } }).connectors;
    try {
      expect(await h.call("startScan")).toBe(true);
      const program = h.lastScan("L")!;
      await h.tick();
      const leftScope = structuredClone(h.tele.scan_scope.L);
      const cell = { row: 1, column: 2, center: { x: 0, y: 0 }, polygon: [] };
      const request = async (kind: "checker" | "pixels", intensity: number, seq: number): Promise<DecoderInspectionRequest> => ({
        kind, cells: [cell], selectedCell: kind === "checker" ? { row: 1, column: 2 } : null, previewInverted: true,
        decoderSource: { seqExact: "100" },
        decoderReadout: { grid: { rows: [{ confidences: [0.875] }] } },
        frame: snapshotPipeFrame(intensity, seq),
      });
      const first = await h.call<Record<"L" | "R", number>>("inspectDecoder", {
        requests: { L: await request("checker", 19, 101), R: await request("pixels", 43, 102) },
      });
      expect(h.tele.decoder_inspection).toEqual(first);
      const newLeft = await h.call<{ L: number }>("inspectDecoder", {
        requests: { L: await request("checker", 27, 103) },
      });
      expect(h.tele.decoder_inspection).toEqual({ ...first, ...newLeft });
      await h.call("stopScan");
      expect(await h.call("getDecoderInspection", { side: "L", id: first.L })).toBeNull();
      const right = await h.call<DecoderInspection>("getDecoderInspection", { side: "R", id: first.R });
      expect(right).toMatchObject({ kind: "pixels", selectedCell: null, source: { seq: 102 } });
      const left = await h.call<DecoderInspection>("getDecoderInspection", { side: "L", id: newLeft.L });
      expect(left).toMatchObject({
        decoderSource: { seqExact: "100" },
        source: {
          seq: 103, deviceTimestampExact: "9007199254741097", systemTimestampExact: "18014398509482179",
        },
        selectedCell: { row: 1, column: 2 },
        pixels: Uint8Array.of(27, 34, 56, 255),
        scan: {
          state: { scan_mode: "sawtooth" },
          scope: leftScope,
          provenance: { scope: "applied-at-freeze", exact_frame_match: false },
          program: { shape: program.program.shape, phase_anchor_ns: program.phaseAnchorNs.toString() },
        },
      });
      const saved = await h.call<string>("saveDecoderInspection", {
        side: "L", id: newLeft.L, path: join(path, "image.png"), selectedCell: null,
      });
      const png = await readFile(saved);
      expect(png[24]).toBe(16);
      expect(png[25]).toBe(6);
      const idat = png.indexOf("IDAT");
      expect([...inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4))).subarray(1)])
        .toEqual([27, 27, 34, 34, 56, 56, 255, 255]);
      const meta = JSON.parse(await readFile(join(path, "image.json"), "utf8"));
      expect(meta.scan).toEqual(JSON.parse(JSON.stringify(left.scan)));
      expect(meta).toMatchObject({
        kind: "checker", previewInverted: true, selectedCell: null,
        source_bit_depth: 8, png_bit_depth: 16, sample_scale: 257,
        source: {
          seq: 103, deviceTimestampExact: "9007199254741097", systemTimestampExact: "18014398509482179",
        },
        metadata: { app: "mirror-link", displayed_frame: { frame: {
          deviceTimestamp: "9007199254741097", systemTimestamp: "18014398509482179",
        } } },
        decoderReadout: { grid: { rows: [{ confidences: [0.875] }] } },
        accessories: { mode: "inspection", peers: { strip: { answer: { pattern: 2 } } } },
      });
      const pixels = await h.call<string>("saveDecoderInspection", {
        side: "R", id: first.R, path: join(path, "pixels.png"),
      });
      expect((await readFile(pixels))[24]).toBe(8);
      const pixelMeta = JSON.parse(await readFile(join(path, "pixels.json"), "utf8"));
      expect(pixelMeta.accessories.peers).toEqual({ strip: { answer: { pattern: 1 } } });
      expect(describe).toHaveBeenCalledTimes(2);
      expect(h.tele.checker_collecting).toEqual({ L: null, R: null });
    } finally {
      h.session.releaseResources();
      await h.session.drained();
      await rm(path, { recursive: true, force: true });
    }
  });

  it("saves exact checker frames after stopping the scan", async () => {
    const h = await harness({ modes: ["Timed"], state: {
      scan_mode: "sawtooth",
      decoder_eyes: { L: { enabled: true, kind: "checker", view: "off" }, R: { enabled: false, view: "off" } },
    } });
    const destination = await mkdtemp(join(tmpdir(), "mirror-checker-session-test-"));
    try {
      expect(await h.call("startScan")).toBe(true);
      const left = ctl.workers.find(w => w.init.params?.kind === "mirror-checker")!;
      const contextId = left.params!.roles.L.contextId;
      expect(h.session.state.checker_capture.L.armed).toBe(true);
      await h.call("setCheckerCapture", { side: "L", count: 2 });
      await h.call("captureShot", {});
      const skipped = join(destination, "skipped");
      await h.call("saveCapture", { path: skipped, format: "png" });
      expect(JSON.parse(await readFile(join(skipped, "checker-L", "collection.json"), "utf8")))
        .toMatchObject({ count: 0, requested: 2, error: "No detected checker cells at capture time" });
      left.result!({ kind: "result", frames: [], values: { L: { ok: true, cells: [], source: {
        contextId, layoutId: 3, width: 1, height: 1, seq: 13, seqExact: "13",
      } } } });
      const request = h.call("captureShot", {});
      await vi.waitFor(() => expect(h.tele.checker_collecting.L).toEqual({ count: 0, total: 2 }));
      const readout: CheckerReadout = { ok: true, cells: [], source: {
        contextId, layoutId: 3, width: 1, height: 1, originX: 11, originY: 3,
        seq: Number.MAX_SAFE_INTEGER + 1, seqExact: "9007199254740993", deviceTimestampExact: "9811111455",
      } };
      left.sample = { role: "L", channels: 4, readout, pixels: Uint8Array.of(12, 34, 56, 255) };
      left.result!({ kind: "result", frames: [], values: { L: readout } });
      await vi.waitFor(() => expect(h.tele.checker_collecting.L).toEqual({ count: 1, total: 2 }));
      const second: CheckerReadout = { ...readout, source: {
        ...readout.source, seqExact: "9007199254740994", deviceTimestampExact: "9811111456",
      } };
      left.sample = { role: "L", channels: 4, readout: second, pixels: Uint8Array.of(13, 34, 56, 255) };
      left.result!({ kind: "result", frames: [], values: { L: second } });
      await request;
      expect(h.tele.checker_collecting.L).toBeNull();
      expect(h.session.state.checker_capture.L.armed).toBe(true);
      const timedExposure = h.triple.leases.L.camera.exposure;
      await h.call("stopScan");
      const saved = join(destination, "saved");
      await h.call("saveCapture", { path: saved, format: "png" });
      const dir = join(saved, "checker-L");
      expect((await readFile(join(dir, "01.png")))[24]).toBe(16);
      const metadata = JSON.parse(await readFile(join(dir, "01.json"), "utf8"));
      expect(metadata.readout.source.seqExact).toBe("9007199254740993");
      expect(metadata.readout.source.originX).toBe(11);
      const secondMetadata = JSON.parse(await readFile(join(dir, "02.json"), "utf8"));
      expect(secondMetadata.readout.source.seqExact).toBe("9007199254740994");
      const collection = JSON.parse(await readFile(join(dir, "collection.json"), "utf8"));
      expect(collection.context.image.source).toBe("checker-decoder-input");
      expect(collection.context.image.exposure).toMatchObject({
        mode: "Timed", timed_duration_us: timedExposure, trigger_widths_us: null,
      });
      const { angle_rad } = collection.context.scan.nominal_pose;
      expect(collection.context.scan.shape).toMatchObject({ kind: "raster", rows: 1 });
      expect(collection.context.calibration.nominal_raw_to_rectified).toEqual(Array.from(conv.A2H.L(angle_rad)));
      expect(collection.context.scan.exact_trigger_join).toBe(false);
      await h.call("setCheckerCapture", { side: "L", armed: false });
      await h.saved();
      expect(ctl.preferences.checker_capture).toEqual({ L: { armed: false, count: 2 }, R: { armed: true, count: 16 } });
      await h.session.closeCheckerCollections();
      await settle();
    } finally {
      await h.session.closeCheckerCollections();
      await rm(destination, { recursive: true, force: true });
    }
  });
});

describe("accessory commands", () => {
  const PULSE_NS = 2_000_000n;
  /** The capture worker over a camera that ends one exposure every 5 ms. */
  function camera(h: Awaited<ReturnType<typeof harness>>) {
    const saved: Array<{ path: string; note?: string }> = [];
    let stamp = 0n;
    ctl.saveShot = async (path, options, shot) => {
      const manifest: Record<string, unknown> = {};
      for (const eye of ["left", "right", "center"] as const) {
        stamp = (ctl.hostNs / 5_000_000n) * 5_000_000n;
        while (stamp < shot.notBeforeNs[eye]) stamp += 5_000_000n;
        manifest[eye] = { frames: [{ seq: Number(stamp / 5_000_000n), timestamp_ns: String(stamp) }] };
      }
      await h.tick(20);
      options.signal?.throwIfAborted();
      options.verify();
      saved.push({ path, note: options.note });
      return { path, manifest };
    };
    return saved;
  }
  const invoke = (h: Awaited<ReturnType<typeof harness>>, command: string, args?: unknown, signal = new AbortController().signal, by: Caller = { kind: "peer", name: "strip" }) =>
    h.session.invokeCommand(command, args, { by, signal, progress: () => {} }) as Promise<any>;
  const listed = (h: Awaited<ReturnType<typeof harness>>) =>
    Object.fromEntries(h.session.commandList().map(c => [c.name, c.unavailable]));

  it("captures once per projected pattern, each from exposures that start after its call, with the note kept", async () => {
    const h = await harness();
    const saved = camera(h);
    expect(await invoke(h, "startScan")).toBe(true);
    await h.tick();
    const notes = [1, 2, 3].map(seed => JSON.stringify({ seed }));
    for (const note of notes) {
      const calledNs = ctl.hostNs;
      const shot = await invoke(h, "capture", { note });
      for (const [frame] of Object.values(shot.frames) as Array<Array<{ timestamp_ns: string }>>)
        expect(BigInt(frame.timestamp_ns) - PULSE_NS).toBeGreaterThan(calledNs);
      expect(shot.path).toBe(saved.at(-1)!.path);
      expect(shot.scan.L).toMatchObject({ mode: "ellipse" });
    }
    expect(saved.map(s => s.note)).toEqual(notes);
    expect(new Set(saved.map(s => s.path)).size).toBe(3);
  });

  it("offers capture only while the scan runs and names why it fails", async () => {
    const h = await harness();
    camera(h);
    expect(listed(h)).toEqual({
      getConfig: null, setConfig: null, startScan: null, stopScan: null,
      capture: "scan stopped", annotate: "no recording is running",
    });
    await expect(invoke(h, "capture", {})).rejects.toMatchObject({ code: "not_scanning" });
    await expect(invoke(h, "annotate", { note: "x" })).rejects.toMatchObject({ code: "not_recording" });
    await invoke(h, "startScan");
    expect(listed(h).capture).toBeNull();
    const stop = new AbortController();
    const cancelled = invoke(h, "capture", {}, stop.signal);
    stop.abort(Object.assign(new Error("gone"), { code: "cancelled" }));
    await expect(cancelled).rejects.toMatchObject({ code: "cancelled" });
    const { L } = await invoke(h, "getConfig");
    const edited = invoke(h, "setConfig", { L: { scan_amp: L.scan_amp / 2 } });
    edited.catch(() => {});
    await expect(invoke(h, "capture", {})).rejects.toMatchObject({ code: "settling" });
    await h.call("stopScan");
    await h.tick();
    await expect(edited).resolves.toMatchObject({ flying: false, L: { scan_amp: L.scan_amp / 2 } });
  });

  it("resolves a setting change at the first exposure of both eyes after the edit settled", async () => {
    const h = await harness();
    await invoke(h, "startScan");
    await h.tick();
    const { L } = await invoke(h, "getConfig");
    let result: any = null;
    const changed = invoke(h, "setConfig", { L: { scan_amp: L.scan_amp / 2 } }).then(config => { result = config; });
    for (let i = 0; i < 40 && h.tele.scan_settling !== false; i++) await h.tick();
    for (let i = 0; i < 20; i++) await h.tick();
    h.record({ cameras: ["L"], triggerNs: ctl.hostNs });
    await h.tick();
    expect(result).toBeNull();
    h.record({ cameras: ["R"], triggerNs: ctl.hostNs });
    await h.tick();
    await changed;
    expect(result.L.scan_amp).toBeCloseTo(L.scan_amp / 2);
    expect(result.R).toEqual(result.L);
    expect(result.flying).toBe(true);
    expect(h.lastScan("L")!.program).not.toEqual(ctl.motion.scans[0]!.program);
  });

  /** Waits until `done`, over at most two seconds. */
  const during = async (h: Awaited<ReturnType<typeof harness>>, done: () => boolean) => {
    await h.tick();
    for (let i = 0; i < 50 && !done(); i++) await h.tick();
    expect(done()).toBe(true);
  };

  describe("tells a recording what each eye flies", () => {
    type InForce = { inForce: number | null; eye: string; atSteadyNs: string };
    const follow = () => {
      const told: InForce[] = [];
      const end = ctl.settings!(change => { if ("inForce" in change) told.push(change as InForce); });
      /** The revision an exposure of the eye flies at this time. */
      const at = (eye: string, ns: bigint) => told.findLast(r => r.eye === eye && BigInt(r.atSteadyNs) <= ns)?.inForce;
      return { told, end, at };
    };

    it("through an edit", async () => {
      const h = await harness();
      expect(follow().told).toEqual([]);
      await invoke(h, "startScan");
      await h.tick();
      const { told, end, at } = follow();
      const first = told[0]!.inForce!;
      expect(told.map(r => [r.eye, r.inForce])).toEqual([["L", first], ["R", first]]);
      const editNs = ctl.hostNs;
      await h.setState("scan_amp", h.state.scan_amp / 2);
      const revision = h.session.stateRevision;
      await during(h, () => told.length === 6);
      for (const eye of ["L", "R"]) {
        const inForceNs = BigInt(told.findLast(r => r.eye === eye)!.atSteadyNs);
        expect([at(eye, editNs - 1n), at(eye, editNs), at(eye, inForceNs - 1n)]).toEqual([first, null, null]);
        expect(at(eye, inForceNs)).toBeGreaterThanOrEqual(revision);
        expect(inForceNs).toBeGreaterThan(ctl.motion.exposes.findLast(e => e.cameras[0] === eye)!.atNs);
      }
      const before = h.session.stateRevision;
      await h.setState("auto_vergence_timeout_s", 7);
      expect(h.session.stateRevision).toBeGreaterThan(before);
      for (let i = 0; i < 20; i++) await h.tick();
      expect(told).toHaveLength(6);
      await invoke(h, "stopScan");
      expect(told.slice(6).map(r => [r.eye, r.inForce])).toEqual([["L", null], ["R", null]]);
      expect([at("L", ctl.hostNs), at("R", ctl.hostNs)]).toEqual([null, null]);
      end();
      expect(follow().told).toEqual([]);
    });

    it("as the settings last flown once the planner refused an edit", async () => {
      const h = await harness();
      await invoke(h, "startScan");
      await h.tick();
      const { told, at } = follow();
      const first = told[0]!.inForce, amplitude = (await invoke(h, "getConfig")).L.scan_amp;
      const flies = () => [at("L", ctl.hostNs), at("R", ctl.hostNs)];
      await h.setState("scan_amp", amplitude * 0.8);
      const flown = h.session.stateRevision;
      await h.tick(); // the replan of the drag, before it settles
      ctl.motion.refuse = () => "Range";
      await h.setState("scan_amp", amplitude / 2);
      expect(flies()).toEqual([null, null]);
      const refused = h.session.stateRevision;
      for (let i = 0; i < 20; i++) await h.tick();
      expect(flies()).toEqual([flown, flown]);
      expect(flown).toBeGreaterThan(first!);
      ctl.motion.refuse = null;
      await h.setState("scan_amp", amplitude);
      for (let i = 0; i < 20; i++) await h.tick();
      expect(flies()[0]).toBeGreaterThan(refused);
      expect(flies()[1]).toBe(flies()[0]);
    });

    it("as an edit under way while a newer one waits behind a refused one's settle", async () => {
      const h = await harness({ state: { scan_mode: "sawtooth", alternating: true } });
      await invoke(h, "startScan");
      await h.tick();
      const { told } = follow();
      ctl.motion.refuse = () => "Range";
      const search = gate();
      await h.setState("scan_amp", 0.8);
      await h.tick(200);
      ctl.motion.searching = search.p;
      await h.tick(200); // the settle of the refused edit searches
      ctl.motion.refuse = null;
      await h.setState("scan_amp", 0.7);
      const newest = h.session.stateRevision;
      const before = told.length;
      ctl.motion.refuse = () => "Range";
      ctl.motion.searching = null;
      search.open();
      await settle(40);
      expect(h.tele.scan_refused.L).not.toBeNull();
      expect(told.slice(before)).toEqual([]);
      ctl.motion.refuse = null;
      for (let i = 0; i < 20; i++) await h.tick();
      expect(told.slice(before).every(r => r.inForce === null || r.inForce >= newest)).toBe(true);
    });

    it("as the settings last flown when the planner refuses an edit late", async () => {
      const h = await harness();
      await invoke(h, "startScan");
      await h.tick();
      const { told, at } = follow();
      const first = told[0]!.inForce;
      await h.setState("scan_hz", 20);
      for (let i = 0; i < 20; i++) await h.tick();
      expect(at("L", ctl.hostNs)).toBeGreaterThan(first!);
      const editedNs = BigInt(told.findLast(r => r.eye === "L")!.atSteadyNs);
      h.fault({ source: "planner", kind: "plan", lane: "L", detail: "Range", index: null });
      await settle(30);
      expect(at("L", editedNs)).toBeNull();
      for (let i = 0; i < 20; i++) await h.tick();
      expect(at("L", ctl.hostNs)).toBe(first);
      expect(at("R", ctl.hostNs)).toBeGreaterThan(first!);
    });
  });

  it("takes a refused setting back: resending what flies is not refused", async () => {
    const h = await harness();
    await invoke(h, "startScan");
    await h.tick();
    const flying = await invoke(h, "getConfig");
    ctl.motion.refuse = () => "Range";
    const refused = invoke(h, "setConfig", { L: { scan_amp: flying.L.scan_amp / 2 } }).catch(e => e.code);
    await during(h, () => h.tele.scan_settling === false);
    await h.tick();
    expect(await refused).toBe("refused");
    ctl.motion.refuse = null;
    const reverted = invoke(h, "setConfig", { L: flying.L });
    reverted.catch(() => {});
    await during(h, () => h.tele.scan_settling === false);
    await h.tick();
    h.record({ cameras: ["L"] });
    h.record({ cameras: ["R"] });
    await h.tick();
    expect(await reverted).toMatchObject({ flying: true, L: { scan_amp: flying.L.scan_amp } });
  });

  it("stays settling while a newer edit's settle waits behind the one in work", async () => {
    const h = await harness({ state: { scan_mode: "sawtooth", alternating: true } });
    await invoke(h, "startScan");
    await h.tick();
    const searches = [gate(), gate()];
    await h.setState("scan_amp", 0.8);
    await h.tick(200);
    ctl.motion.searching = searches[0].p;
    await h.tick(200); // the first settle searches
    await h.setState("scan_amp", 0.7);
    await h.tick(400); // the second waits behind it
    ctl.motion.searching = searches[1].p;
    searches[0].open();
    await settle(40);
    expect(h.tele.scan_settling).toBe(true);
    searches[1].open();
    await settle(40);
    for (const eye of ["L", "R"]) h.record({ cameras: [eye] });
    await settle();
    expect(h.tele.scan_settling).toBe(false);
  });

  it("counts no exposure of the replaced windows as the new settings", async () => {
    const h = await harness();
    camera(h);
    await invoke(h, "startScan");
    await h.tick();
    const old = { L: ctl.motion.exposes.at(-2)!.id, R: ctl.motion.exposes.at(-1)!.id };
    let result: any = null;
    const changed = invoke(h, "setConfig", { L: { scan_hz: 20 } }).then(config => { result = config; });
    for (let i = 0; i < 30; i++) await h.tick();
    expect(ctl.motion.exposes.at(-1)!.id).not.toBe(old.R);
    for (const eye of ["L", "R"] as const) h.record({ cameras: [eye], requestId: old[eye] });
    await h.tick();
    expect(result).toBeNull();
    expect(h.tele.scan_settling).toBe(true);
    await expect(invoke(h, "capture", {})).rejects.toMatchObject({ code: "settling" });
    for (let i = 0; i < 2; i++) {
      h.record({ cameras: ["L"] });
      h.record({ cameras: ["R"] });
      await h.tick();
    }
    await changed;
    expect(result.flying).toBe(true);
    expect(h.tele.scan_settling).toBe(false);
  });

  it("labels a capture with the scan it was taken of, not one edited while it saves", async () => {
    const h = await harness();
    camera(h);
    await invoke(h, "startScan");
    await h.tick();
    const shoot = ctl.saveShot!;
    ctl.saveShot = async (...args) => {
      const shot = await shoot(...args);
      h.call("stopScan");
      await h.tick();
      return shot;
    };
    expect((await invoke(h, "capture", {})).scan.L).toMatchObject({ mode: "ellipse" });
  });

  it("does not start a scan whose call was cancelled during the search", async () => {
    const h = await harness();
    const search = gate();
    ctl.motion.searching = search.p;
    const call = new AbortController();
    const starting = invoke(h, "startScan", undefined, call.signal).catch(e => e.code);
    await settle();
    call.abort(Object.assign(new Error("gone"), { code: "cancelled" }));
    await settle(30);
    search.open();
    expect(await starting).toBe("cancelled");
    expect(ctl.motion.scans).toHaveLength(0);
    expect(h.tele.scan ?? null).toBeNull();
  });

  it("answers refused when the planner refuses the edit late, and sends the edit once", async () => {
    const h = await harness();
    await invoke(h, "startScan");
    await h.tick();
    const flown = () => ctl.motion.scans.filter(c => c.eye === "L" && c.program.shape.periodUs === 50_000).length;
    let outcome: string | null = null, refused = 0;
    invoke(h, "setConfig", { L: { scan_hz: 20 } }).then(() => { outcome = "flying"; }, e => { outcome = e.code; });
    const turn = async () => {
      await h.tick();
      for (; refused < flown(); refused++) h.fault({ source: "planner", kind: "plan", lane: "L", detail: "Range", index: null });
      await settle();
    };
    for (let i = 0; i < 50; i++) await turn();
    expect(flown()).toBe(1);
    expect(h.tele.scan_refused.L).toMatchObject({ fault: "Range" });
    for (const eye of ["L", "R"]) h.record({ cameras: [eye] });
    await turn();
    expect(h.tele.scan_settling).toBe(false);
    expect(outcome).toBe("refused");
    const scans = ctl.motion.scans.length;
    await h.setState("scan_hz", 25);
    await turn();
    expect(ctl.motion.scans.length).toBeGreaterThan(scans);
  });

  it.each([
    { source: "actuation", kind: "closed", detail: "The controller disconnected" },
    { source: "actuation", kind: "halted", detail: "Mirror output was switched off" },
    { source: "planner", kind: "hostStale", lane: null, detail: "host unresponsive; motion halted" },
  ])("a stream that ends ($source $kind) stops the scan and its settling", async (fault) => {
    const h = await harness();
    await invoke(h, "startScan");
    await h.tick();
    const edited = invoke(h, "setConfig", { L: { scan_hz: 20 } });
    for (let i = 0; i < 20; i++) await h.tick();
    expect(h.tele.scan_settling).toBe(true);
    for (const eye of ["L", "R"]) h.record({ cameras: [eye], status: "Cancelled" });
    h.fault(fault);
    for (let i = 0; i < 3; i++) await h.tick();
    expect(h.tele.scan_settling).toBe(false);
    expect(h.tele.scan).toBeNull();
    expect(h.tele.scan_blocked).toMatchObject({ kind: fault.kind === "halted" ? "halted" : "stopped" });
    expect(await edited).toMatchObject({ flying: false });
  });

  it("refuses a start while the output is off and scans once it returns", async () => {
    const h = await harness();
    ctl.permitted = false;
    try {
      h.fault({ source: "actuation", kind: "halted", detail: "Mirror output was switched off" });
      await h.tick();
      expect(h.tele.scan_blocked).toMatchObject({ kind: "halted", text: "halted" });
      const scans = ctl.motion.scans.length;
      await invoke(h, "startScan").catch(() => {});
      expect(ctl.motion.scans).toHaveLength(scans);
      expect(h.tele.scan_blocked).toMatchObject({ kind: "halted" });
    } finally {
      ctl.permitted = true;
    }
    await invoke(h, "startScan");
    await h.tick();
    expect(h.tele.scan).not.toBeNull();
    expect(h.tele.scan_blocked).toBeNull();
  });

  it("a trim after the output was off moves its own eye; the next steer moves both", async () => {
    const h = await harness();
    ctl.permitted = false;
    try {
      h.fault({ source: "actuation", kind: "halted", detail: "Mirror output was switched off" });
      await h.tick();
    } finally {
      ctl.permitted = true;
    }
    ctl.motion.follows.length = 0;
    await invoke(h, "steerEye", { side: "L", pos: { x: 5, y: 0 } });
    expect(new Set(ctl.motion.follows.map(({ eye }) => eye))).toEqual(new Set(["L"]));
    await invoke(h, "steer", { x: 10, y: 10 });
    expect(ctl.motion.follows.at(-1)!.eye).not.toBe("L");
    await h.tick();
  });

  it.each(["start", "edit"])("drops the %s whose search outlasts a halt, though the output is back", async (what) => {
    const h = await harness();
    if (what === "edit") await invoke(h, "startScan");
    const search = gate();
    ctl.motion.searching = search.p;
    const scans = ctl.motion.scans.length;
    if (what === "edit") await h.setState("scan_amp", 0.7);
    else void h.call("startScan").catch(() => {});
    await settle(30);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.tele.scan_preparing).toBe(true);
    h.fault({ source: "actuation", kind: "halted", detail: "Mirror output was switched off" });
    const followed = ctl.motion.follows.length;
    ctl.motion.searching = null;
    search.open();
    await settle(30);
    await vi.advanceTimersByTimeAsync(200);
    await settle(60);
    expect(h.tele.scan ?? null).toBeNull();
    expect(ctl.motion.scans).toHaveLength(scans);
    expect(ctl.motion.follows).toHaveLength(followed);
  });

  it("a scan that a lost link ended stays ended once the controller is back, until Start", async () => {
    const h = await harness();
    await invoke(h, "startScan");
    await h.tick();
    const scans = ctl.motion.scans.length, was = ctl.controller;
    h.fault({ source: "actuation", kind: "closed", detail: "The controller disconnected" });
    ctl.controller = null;
    await settle(30);
    await vi.advanceTimersByTimeAsync(200);
    const followed = ctl.motion.follows.length;
    ctl.controller = { ...was } as typeof was;
    await vi.advanceTimersByTimeAsync(1_000);
    await settle(60);
    expect(h.tele.scan).toBeNull();
    expect(ctl.motion.scans).toHaveLength(scans);
    expect(ctl.motion.follows).toHaveLength(followed);
    await invoke(h, "startScan");
    await h.tick();
    expect(h.tele.scan).not.toBeNull();
  });

  it("drops a start queued before a halt, though the output is back when its turn comes", async () => {
    const h = await harness();
    const search = gate();
    ctl.motion.searching = search.p;
    void h.call("startScan").catch(() => {});
    await settle(30);
    const again = h.call("startScan"); // its turn comes once the first one's search ends
    await settle(30);
    const scans = ctl.motion.scans.length;
    h.fault({ source: "actuation", kind: "halted", detail: "Mirror output was switched off" });
    ctl.motion.searching = null;
    search.open();
    await settle(30);
    await vi.advanceTimersByTimeAsync(200);
    await settle(60);
    await again;
    expect(h.tele.scan ?? null).toBeNull();
    expect(ctl.motion.scans).toHaveLength(scans);
  });

  /** The params the `vergence` node last got. */
  const loop = () => ctl.params["win/mirror-link/vergence"] as VergenceParams;
  let pairs = 0;
  /** What a pair says of the places: the left eye's is the chosen one, the right eye has none that counts. */
  const places = { target: { x: 30, y: 20 }, eyes: { L: { place: { x: 4, y: -1 } }, R: { place: null } }, scores: { L: 0.7, R: 0 } };
  /** The node shows a pair and the pose it is on now. */
  function pair(dof: object = {}, verdict = "stepped") {
    const { set } = loop();
    ctl.emit!("win/mirror-link/vergence", { set: set!.n, dof: { ...set!.dof, ...dof }, verdict, settled: true, pairs: ++pairs, ...places });
  }

  it("the idle lanes follow the tracks the loop feeds, from the pose they hold", async () => {
    const h = await harness();
    await h.call("steer", { x: 30, y: 20 });
    await h.setState("verge", 0.3);
    await h.call("startVergence");
    expect(ctl.motion.tracks[1]!.source).toBe("win/mirror-link/mirror/L");
    expect(ctl.motion.tracks[2]!.source).toBe("win/mirror-link/mirror/R");
    expect(loop()).toMatchObject({ hold: false, set: { point: { x: 30, y: 20 } } });
    expect(loop().set!.dof!.verge).toBeCloseTo(0.3, 6);
    expect(ctl.motion.tracks[1]!.pose!.distanceMm).toBeCloseTo(BASELINE / 0.09, 3);
    expect(ctl.motion.follows.slice(-2)).toEqual([{ eye: "L", target: { track: 1 } }, { eye: "R", target: { track: 2 } }]);

    pair({ verge: 0.4 });
    await h.tick();
    expect(h.tele.vergence_status).toBe("tracking");
    expect(h.tele.vergence_dof).toEqual({ verge: 0.4, shift: 0 });
    expect(h.session.state.verge).toBe(0.3);
    expect(h.tele.vergence_places).toEqual({ L: { x: 34, y: 19, score: 0.7 }, R: null });
    await h.call("stopVergence");
    expect(h.tele.vergence_places).toEqual({ L: null, R: null });
    expect([h.tele.vergence_dof, h.session.state.verge]).toEqual([null, 0.4]);
    expect(ctl.motion.follows.at(-1)).toMatchObject({ eye: "both", target: { distanceMm: expect.closeTo(BASELINE / 0.16, 6) } });
    expect(ctl.motion.tracks).toEqual({});
  });

  it("a slider and a steer are writes of the loop's pose", async () => {
    const h = await harness();
    await h.call("startVergence");
    pair({ panX: 0.01, verge: 0.2 });
    await h.setState("verge", 0.5);
    expect(loop().set!.dof).toEqual({ verge: 0.5 });
    await h.call("steer", { x: 12, y: 8 });
    expect(loop().set).toMatchObject({ point: { x: 12, y: 8 }, dof: { panX: 0, panY: 0 } });
  });

  it("what the loop reaches is no settings change while it runs, until a scan flies it", async () => {
    const h = await harness();
    await h.setState("verge", 0.3);
    await h.call("startVergence");
    const told: any[] = [], end = ctl.settings!(change => { told.push(change); });
    told.length = 0;
    pair({ verge: 0.4 });
    await h.tick(120);
    expect(h.tele.vergence_dof).toMatchObject({ verge: 0.4 });
    expect(told).toEqual([]);
    await h.call("startScan");
    expect(told).toContainEqual(expect.objectContaining({ by: "session", set: { verge: 0.4 } }));
    end();
    const first: any[] = [];
    ctl.settings!(change => { first.push(change); })();
    expect(first[0].set.verge).toBe(0.4);
    const inForce = first.filter(change => "inForce" in change).map(change => change.inForce);
    expect(inForce).toHaveLength(2);
    for (const revision of inForce) expect(revision).toBeGreaterThanOrEqual(told.find(change => change.set?.verge === 0.4).rev);
  });

  it("a held slider shows what it set, and only that goes to the loop again on release", async () => {
    const h = await harness();
    await h.call("startVergence");
    pair({ verge: 0.2, v_shift: 0.01 });
    await h.tick(120);
    await h.call("holdDof", true);
    await h.setState("verge", 0.5);
    pair({ verge: 0.4, v_shift: 0.02 });
    await h.tick(120);
    expect(h.tele.vergence_dof).toMatchObject({ verge: 0.5 });
    const { n } = loop().set!;
    await h.call("holdDof", false);
    expect(loop().set).toMatchObject({ n: n + 1, dof: { verge: 0.5 } });
    expect(loop().set!.dof).not.toHaveProperty("v_shift");
    expect(h.tele.vergence_dof!.shift).toBeCloseTo(0.02 * 180 / Math.PI, 6);
  });

  it("the loop holds the scan's centre, and the lanes go back to their tracks after it", async () => {
    const h = await harness();
    await h.call("startVergence");
    pair({ verge: 0.2 });
    await h.call("startScan");
    expect(loop()).toMatchObject({ hold: true, set: { dof: { verge: 0.2 } } });
    pair({}, "held");
    await h.tick();
    expect(h.tele.vergence_status).toBe("paused: scanning");
    await h.call("stopScan");
    expect(loop().hold).toBe(false);
    expect(ctl.motion.follows.at(-1)).toEqual({ eye: "R", target: { track: 2 } });
  });

  it.each([
    ["R is refused", (h: Awaited<ReturnType<typeof harness>>) => { ctl.motion.refuse = call => call.eye === "R" ? "Range" : null; return h.call("startScan"); }],
    ["arming fails", (h: Awaited<ReturnType<typeof harness>>) => { h.triple.leases.R.reconfigure = async () => { throw new Error("gone"); }; return h.call("startScan"); }],
    ["it is cancelled once L flies", (h: Awaited<ReturnType<typeof harness>>) => {
      const call = new AbortController(), { reconfigure } = h.triple.leases.R;
      h.triple.leases.R.reconfigure = async (fn: any) => { setImmediate(() => call.abort(new Error("gone"))); return reconfigure(fn); };
      return invoke(h, "startScan", undefined, call.signal).catch(() => false);
    }],
  ])("both eyes go back to the loop's pose when a scan cannot start: %s", async (_, start) => {
    const h = await harness();
    await h.call("startVergence");
    pair({ verge: 0.3 });
    const follow = { L: { track: 1 }, R: { track: 2 } };
    expect(ctl.motion.lanes).toEqual(follow);
    expect(await start(h)).toBe(false);
    await settle();
    expect(ctl.motion.scans.map(({ eye }) => eye)).toContain("L");
    expect(ctl.motion.lanes).toEqual(follow);
    for (const id of [1, 2]) expect(ctl.motion.tracks[id]!.pose!.distanceMm).toBeCloseTo(BASELINE / 0.09, 3);
    expect(loop().hold).toBe(false);
  });

  it("vergence holds while the output is off, and only a drag after it returns moves the mirrors", async () => {
    const h = await harness();
    await h.call("steer", { x: 30, y: 20 });
    await h.call("startVergence");
    pair({ verge: 0.2 });
    await h.tick();
    expect(h.tele.vergence_status).toBe("tracking");
    ctl.permitted = false;
    try {
      h.fault({ source: "actuation", kind: "halted", detail: "Mirror output was switched off" });
      await h.call("steer", { x: 32, y: 20 });
      const sent = ctl.motion.follows.length;
      pair({ verge: 0.2 }, "not following");
      await h.tick();
      expect(h.tele.vergence_status).toBe("hold: mirrors not following");
      expect(h.tele.vergence_dof).toMatchObject({ verge: 0.2 });
      ctl.permitted = true;
      await h.call("stopVergence");
      await h.tick();
      expect(ctl.motion.follows).toHaveLength(sent);
      await h.call("steer", { x: 34, y: 20 });
      expect(ctl.motion.follows.length).toBeGreaterThan(sent);
    } finally {
      ctl.permitted = true;
    }
  });

  it("vergence returns to the last pose the mirrors took when a step is refused", async () => {
    const h = await harness();
    await h.call("startVergence");
    pair({ verge: 0.3 });
    await h.tick(120);
    const written = loop().set!.n;
    for (let i = 0; i < 40; i++) {
      h.fault({ source: "planner", kind: "plan", lane: "L", detail: "Range" });
      pair({ verge: 0.3 }, "not following");
      await h.tick(33);
      expect(h.tele.vergence_status).toBe("hold: mirrors not following");
    }
    expect(h.tele.vergence_dof).toMatchObject({ verge: 0.3 });
    expect(loop().set!.n).toBe(written); // the node takes the step back, no message does
    await h.tick(120);
    pair();
    await h.tick();
    expect(h.tele.vergence_status).toBe("tracking");
  });

  it("a scan started by hand keeps the centre it was asked at, whatever the loop shows meanwhile", async () => {
    const h = await harness();
    await h.call("startVergence");
    pair({ panX: 0.01, verge: 0.2 });
    let found!: () => void;
    ctl.motion.searching = new Promise(resolve => { found = resolve; });
    const started = h.call("startScan");
    await h.tick();
    expect(loop()).toMatchObject({ hold: true, set: { dof: { panX: 0.01, verge: 0.2 } } });
    const before = loop().set!;
    ctl.emit!("win/mirror-link/vergence", { set: before.n, dof: { ...before.dof, panX: 0.08, verge: 0.9 }, verdict: "stepped", pairs: ++pairs, ...places });
    found();
    ctl.motion.searching = null;
    expect(await started).toBe(true);
    const centre = ctl.motion.scans.at(-1)!;
    await h.call("stopScan");
    expect(h.tele.vergence_dof).toMatchObject({ verge: 0.2 });
    expect(JSON.stringify(centre, (_, v) => typeof v === "bigint" ? String(v) : v)).not.toContain("0.08");
    expect(loop()).toMatchObject({ hold: false, set: { dof: { panX: 0.01, verge: 0.2 } } });
  });

  it("starts again from the pose the mirrors last had when the controller returns", async () => {
    const h = await harness();
    await h.call("startVergence");
    pair({ panX: 0.004, verge: 0.3 });
    for (let i = 0; i < 40; i++) pair({ panX: 0.004, verge: 0.3 }, "not following");
    h.fault({ source: "actuation", kind: "halted", detail: "Controller closed" });
    await h.call("steer", { x: 0, y: 0 });
    expect(ctl.motion.tracks[1]!.pose!.distanceMm).toBeCloseTo(BASELINE / 0.09, 3);
  });

  it("hears a cancel that arrives while it writes camera registers", async () => {
    const h = await harness();
    const call = new AbortController();
    const { reconfigure } = h.triple.leases.R;
    h.triple.leases.R.reconfigure = async (fn) => {
      setImmediate(() => call.abort(Object.assign(new Error("gone"), { code: "cancelled" })));
      return reconfigure(fn);
    };
    expect(await invoke(h, "startScan", undefined, call.signal).catch(e => e.code)).toBe("cancelled");
    expect(h.triple.leases.L.camera.features.TriggerMode).toBe("Off");
    expect(h.tele.scan ?? null).toBeNull();
  });

  it("stops the scan it started when its call is cancelled after the mirrors moved", async () => {
    const h = await harness();
    const { reconfigure } = h.triple.leases.R;
    const gain = gate();
    h.triple.leases.R.reconfigure = async (fn) => {
      if (ctl.motion.exposes.length) await gain.p;
      return reconfigure(fn);
    };
    const call = new AbortController();
    const starting = invoke(h, "startScan", undefined, call.signal).catch(e => e.code);
    await vi.waitFor(() => expect(ctl.motion.exposes.length).toBeGreaterThan(0));
    const follows = ctl.motion.follows.length;
    call.abort(Object.assign(new Error("gone"), { code: "cancelled" }));
    gain.open();
    expect(await starting).toBe("cancelled");
    expect(ctl.motion.cancelled.sort()).toEqual(ctl.motion.exposes.map(e => e.id).sort());
    expect(ctl.motion.follows.length).toBeGreaterThan(follows);
    expect(h.triple.leases.L.camera.features.TriggerMode).toBe("Off");
    expect(h.tele.scan ?? null).toBeNull();
  });

  it("stores settings while the scan is stopped and says so; linked eyes take L only", async () => {
    const h = await harness();
    expect(await invoke(h, "setConfig", { L: { scan_hz: 20 } })).toMatchObject({ flying: false, L: { scan_hz: 20 } });
    expect((await invoke(h, "getConfig")).R.scan_hz).toBe(20);
    await expect(invoke(h, "setConfig", { R: { scan_hz: 30 } })).rejects.toMatchObject({ code: "eyes_linked" });
    await expect(invoke(h, "setConfig", { linked: false, R: { scan_hz: 30 } })).rejects.toMatchObject({ code: "refused" });
    expect(h.state.scan_synced).toBe(true);
    const agent = { kind: "agent", name: "Agent" } as const;
    expect(await invoke(h, "setConfig", { linked: false, R: { scan_hz: 30 } }, undefined, agent)).toMatchObject({ flying: false });
    expect(await invoke(h, "getConfig")).toMatchObject({ linked: false, L: { scan_hz: 20 }, R: { scan_hz: 30 } });
  });
});
