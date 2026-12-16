// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MirrorLink session over fake seams (spec docs/spec/application/mirror-link.md
// §scan-patterns, §lifecycle, §actuation, §exposure-windows, §triangle-flip):
//   - spec building for both patterns through the EXACT chain,
//   - start refuses without a v2.2 controller (and touches no camera),
//   - camera programming + restore around a run,
//   - live geometry → throttled, latest-wins restart,
//   - a period change restarts the run (cameras kept),
//   - triangle window sync mirroring,
//   - flip pipe lifecycle + anchor pushes, the ring reader re-binding,
//   - telemetry shapes + the once-per-run warnings.
// The session runs over a real Channel pair (fake-endpoint); every native /
// hardware seam is mocked (the calibrate-intrinsic-session pattern).

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { inflateSync } from "node:zlib";
import type { CheckerCapture, CheckerReadout } from "@lib/checker-decoder";
import type { DecoderInspection, DecoderInspectionRequest } from "@lib/decoder-inspection";
import { snapshotPreviewFrame, type PreviewCaptureFrame } from "@lib/capture-preview";
import { createPipeConsumer } from "@lib/orchestrator/pipe-consumer";
import { createShmClient } from "@lib/orchestrator/shm-client";
import { PIPE_READ_DONE, pipeReadFrameFields, type PipeReadRequest } from "@lib/orchestrator/shm-messages";
import type { CaptureAttachment } from "@orchestrator/capture-helper";
import { externalTelemetry } from "@orchestrator/external-telemetry";
import { BLINKCODE_STRIP_TOPICS, blinkCodeStripPattern } from "@lib/telemetry/blinkcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Channel, topic } from "@lib/orchestrator/protocol";
import type { Point2d } from "core/Geometry";
import { createEndpointPair, flush } from "./fake-endpoint";
import { mergeDecoderEyes } from "../lib/decoder-transport";

// --- controllable seams (hoisted for the vi.mock factories) -----------------

type Spec = {
  periodUs: number;
  samples: { tOffsetUs: number; left: Point2d; right: Point2d }[];
  markers?: { tOffsetUs: number; pulseUs: number; cameras?: string[] }[];
  step?: boolean;
};

const ctl = vi.hoisted(() => ({
  preferences: {} as Record<string, unknown>,
  intrinsicFov: {} as Record<string, number>,
  controller: null as null | {
    v22Capable: boolean;
    v23Capable?: boolean;
    dv: number;
    clockCalibrated?: boolean;
    clockOffsetNs?: bigint;
    terminalTrajectoryCapable?: boolean;
  },
  /** `activeController()` reads — every sample's volt clamp reads it once, so
   *  the delta counts spec builds. */
  controllerReads: 0,
  trajectories: [] as Array<FakeTrajectory>,
  openError: null as Error | null,
  /** When set, the matching call parks on it (an in-flight open/start). */
  openGate: null as Promise<void> | null,
  startGate: null as Promise<void> | null,
  /** Parks one trajectory's START (by its index in `trajectories`). */
  startGateAt: null as null | { index: number; gate: Promise<void> },
  captureSnapshot: null as null | ((reset: boolean, indexed: boolean) => any),
  nextId: 1,
  /** Ordered teardown-relevant events (trajectory stop/close, position close). */
  events: [] as string[],
  pacerTick: null as null | (() => void),
  positionUpdates: 0,
  triggerOn: [] as string[],
  triggerOff: [] as string[],
  reports: [] as string[],
  wirings: [] as Array<{
    nodes: Array<{ id: string; kind: string }>;
    edges: unknown[];
  }>,
  workers: [] as Array<{ init: { pipes: Array<{ role: string; shmName?:string }>; meterName?:string; params?:Record<string,any> }; result?:(r:any)=>void; params?:Record<string,any>; sample?:CheckerCapture }>,
  /** When set, every worker's `sendParams` throws it. */
  sendParamsError: null as Error | null,
  decoderSpawnFailure: null as "L"|"R"|null,
  /** A worker meter name whose spawn throws. */
  spawnFailure: null as string | null,
  hostNs: 1_000_000_000n,
  /** The triple `acquireTriple` hands out — built per test (fake cameras). */
  triple: null as unknown,
  /** `pushHomography` calls (the rectify pipes' nominal H). */
  hPushes: [] as Array<{ id: string; hostNs: bigint; h: number[] }>,
}));

// A class can't be hoisted with vi.hoisted, so the trajectory is a plain
// factory-built object typed here.
type FakeTrajectory = {
  name: string;
  id: number;
  spec: Spec;
  state: string;
  startedAt: bigint | null;
  /** `start()` calls (a cancelled start never sends one). */
  startCalls: number;
  stops: number;
  closes: number;
  frameCbs: Array<(f: unknown) => void>;
  stateCbs: Array<(s: string, d: { controllerAvailable: boolean }) => void>;
  start(at?: bigint): Promise<void>;
  stop(): Promise<void>;
  close(): Promise<void>;
  onFrame(cb: (f: unknown) => void): () => void;
  onStateChange(
    cb: (s: string, d: { controllerAvailable: boolean }) => void,
  ): () => void;
  push(f: Partial<FrameOut>): void;
  setState(s: string): void;
};
type FrameOut = {
  trajectoryId: number;
  marker: number | null;
  cycle: number;
  status: string;
  frameId: number;
  tTrigger: bigint;
  tExposure: bigint;
  left: Point2d;
  right: Point2d;
};

// Hardware completion grace is exercised separately over an explicit drain gate.
vi.mock("@orchestrator/trajectory-grace",()=>({trajectoryGraceUs:()=>0}));
vi.mock("@orchestrator/controller-node", () => {
  const makeTrajectory = (name: string, spec: Spec): FakeTrajectory => {
    const t: FakeTrajectory = {
      name,
      id: ctl.nextId++,
      spec,
      state: "ready",
      startedAt: null,
      startCalls: 0,
      stops: 0,
      closes: 0,
      frameCbs: [],
      stateCbs: [],
      async start(at) {
        t.startCalls++;
        t.startedAt = at ?? null;
        // The node holds inputs (state running) BEFORE the START await.
        t.state = "running";
        if (ctl.startGate) await ctl.startGate;
        if (ctl.startGateAt && ctl.trajectories[ctl.startGateAt.index] === t) await ctl.startGateAt.gate;
      },
      async stop() {
        t.stops++;
        ctl.events.push("traj-stop");
        if (t.state === "running") t.state = "ready";
      },
      async close() {
        t.closes++;
        ctl.events.push("traj-close");
        t.state = "closed";
      },
      onFrame(cb) {
        t.frameCbs.push(cb);
        return () => void (t.frameCbs = t.frameCbs.filter((x) => x !== cb));
      },
      onStateChange(cb) {
        t.stateCbs.push(cb);
        return () => void (t.stateCbs = t.stateCbs.filter((x) => x !== cb));
      },
      push(f) {
        const full: FrameOut = {
          trajectoryId: t.id,
          marker: 0,
          cycle: 0,
          status: "OK",
          frameId: 1,
          tTrigger: 0n,
          tExposure: 0n,
          left: { x: 0, y: 0 },
          right: { x: 0, y: 0 },
          ...f,
        };
        for (const cb of t.frameCbs) cb(full);
      },
      setState(s) {
        t.state = s;
        for (const cb of t.stateCbs) cb(s, { controllerAvailable: false });
      },
    };
    return t;
  };
  const node = {
    openPosition: () => ({
      streamId: null,
      update: (p: { left: Point2d; right: Point2d }) => {
        ctl.positionUpdates++;
        return p;
      },
      close: async () => void ctl.events.push("pos-close"),
    }),
    async openTrajectory(spec: Spec, opts: { name: string }) {
      if (ctl.openGate) await ctl.openGate;
      if (ctl.openError) throw ctl.openError;
      const t = makeTrajectory(opts.name, spec);
      ctl.trajectories.push(t);
      return t;
    },
  };
  return {
    controllerNode: () => node,
    startPacer: (_ms: number, tick: () => void) => {
      ctl.pacerTick = tick;
      return () => {
        ctl.pacerTick = null;
      };
    },
    trajectoryNodeId: () => "controller/trajectory",
    expectedTriggerNs: (
      start: bigint,
      cycle: number,
      periodUs: number,
      offsetUs: number,
    ) =>
      start +
      BigInt(cycle) * BigInt(periodUs) * 1000n +
      BigInt(offsetUs) * 1000n,
  };
});

vi.mock("@orchestrator/controller", () => ({
  TRAJECTORY_MAX_TABLES: 4,
  activeController: () => {
    ctl.controllerReads++;
    return ctl.controller;
  },
  TrajectoryCapacityError: class TrajectoryCapacityError extends Error {
    constructor() {
      super("Trajectory capacity (4 tables) exceeded");
    }
  },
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
    // arv_camera_set_trigger resets the activation (camera-trigger.ts).
    lease.camera.features.TriggerMode = "On";
    lease.camera.features.TriggerActivation = "RisingEdge";
    return { lineInverter: null };
  },
  disableHardwareTrigger: async (lease: { camera: FakeCam }) => {
    if (lease.camera.features.ExposureMode === "TriggerWidth")
      throw new Error("Blackfly S refuses TriggerMode=Off while in TriggerWidth");
    ctl.triggerOff.push(lease.camera.serial);
    lease.camera.features.TriggerMode = "Off";
  },
}));

vi.mock("@orchestrator/diagnostics", () => ({
  report: (scope: string, message: string) =>
    void ctl.reports.push(`${scope}: ${message}`),
  span: () => {},
  timeSpan: async <T>(_n: string, fn: () => Promise<T>) => fn(),
}));

vi.mock("@orchestrator/graph-topology", () => ({
  registerGraphWiring: (w: (typeof ctl.wirings)[number]) => {
    ctl.wirings.push(w);
    return () => {
      const i = ctl.wirings.indexOf(w);
      if (i >= 0) ctl.wirings.splice(i, 1);
    };
  },
}));

vi.mock("@orchestrator/vision-worker-host", () => ({
  createVisionWorker: (init: (typeof ctl.workers)[number]["init"],result:(r:any)=>void) => {
    if(ctl.decoderSpawnFailure && init.meterName===`win/mirror-link/chip-decoder/${ctl.decoderSpawnFailure}`)throw new Error("decoder spawn failed");
    if(ctl.spawnFailure && init.meterName===ctl.spawnFailure)throw new Error("worker spawn failed");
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
      terminate: () => {
        const i = ctl.workers.indexOf(w);
        if (i >= 0) ctl.workers.splice(i, 1);
      },
    };
  },
}));

vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({
    active: false,
    start: async () => true,
    stop: async () => true,
  }),
}));

vi.mock("@orchestrator/capture-helper", () => ({
  CAPTURE_RING_DEPTH: 4,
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

vi.mock("@orchestrator/registry", () => ({
  cameraPipeSpec: (camera: { serial: string }) => ({
    id: `camera/${camera.serial}/convert`,
    pixelFormat: "RGBA8",
    dtype: "U8",
    width: 64,
    height: 48,
    channels: 4,
    stride: 256,
    bytesPerFrame: 64 * 48 * 4,
    ringDepth: 4,
  }),
}));

vi.mock("@orchestrator/raw-pipe", () => ({
  rawPipeSpec: (_c: unknown, id: string) => ({ id }),
}));

vi.mock("@orchestrator/store-hub", () => ({
  read: async () => structuredClone(ctl.preferences),
  update: async (_path: unknown, patch: Record<string, unknown>) => {
    Object.assign(ctl.preferences, structuredClone(patch));
  },
}));

vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => ctl.triple,
  loadIntrinsic: async (camera: { serial: string }) => ({
    undistort: ctl.intrinsicFov[camera.serial]
      ? { fov: { y: ctl.intrinsicFov[camera.serial] } }
      : null,
  }),
}));

import { mirrorLink } from "@modules/mirror-link/contract";
import mirrorLinkSession from "@modules/mirror-link/session";
import {
  scanAngles,
  patternOffset,
  patternPeriodUs,
  sweepUs,
} from "@modules/mirror-link/scan";

// --- fakes -------------------------------------------------------------------

/** A timing-capable fake camera: free-running Timed exposure by default. */
class FakeCam {
  frame_rate_enable = true;
  frame_rate = 30;
  frame_rate_range = { min: 1, max: 60 };
  exposure = 12_000;
  readonly exposure_range = { min: 20, max: 30e6 };
  exposure_auto: "Off" | "Once" | "Continuous" = "Continuous";
  gain = 3;
  gain_auto: "Off" | "Once" | "Continuous" = "Off";
  readonly gain_range = { min: 0, max: 24 };
  readonly features: Record<string, string> = {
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
    if (name === "Width") return 64;
    if (name === "Height") return 48;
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
    delayCompensationMs: 0,
    configPath: [],
  };
}

type Anchor = { tStart: bigint; tEnd: bigint; flip: boolean };
type ProbeRow = {
  frames: number;
  flipped: number;
  unmatched: number;
  matchedSkewNs?: number;
};

function makeFlipSeam() {
  const pools: Record<string, Anchor[]> = {};
  const seam = {
    advertised: [] as Array<{ id: string; width?: number }>,
    attached: [] as Array<{
      src: string;
      id: string;
      toleranceNs: bigint;
      anchorFrom?: string;
    }>,
    detached: [] as string[],
    unadvertised: [] as string[],
    pools,
    probes: {} as Record<string, ProbeRow>,
    advertise: (spec: { id: string; width?: number }) => {
      seam.advertised.push({ id: spec.id, width: spec.width });
      return 1;
    },
    unadvertise: (id: string) => void seam.unadvertised.push(id),
    attach: (
      src: string,
      id: string,
      o: { toleranceNs: bigint; anchorFrom?: string },
    ) => {
      seam.attached.push({
        src,
        id,
        toleranceNs: o.toleranceNs,
        anchorFrom: o.anchorFrom,
      });
      pools[id] = [];
      // A fresh brick counts from 0.
      delete seam.probes[id];
    },
    pushAnchor: (id: string, a: Anchor) => void pools[id]!.push(a),
    probe: (id: string) => {
      const p = seam.probes[id] ?? { frames: 0, flipped: 0, unmatched: 0 };
      return {
        matchedSkewNs: 0,
        ...p,
        anchorPoolSize: pools[id]?.length ?? 0,
        anchorDrops: 0,
      };
    },
    detach: (id: string) => void seam.detached.push(id),
  };
  return seam;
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

async function harness(
  opts: {
    calibrated?: boolean;
    modes?: string[];
    maxFps?: number;
    configureCameras?: (cameras: { L: FakeCam; C: FakeCam; R: FakeCam }) => void;
    decoderSpawnFailure?: "L"|"R";
    optical?: { focalY: number; L: number | null; R: number | null; override?: number };
    state?: Record<string, unknown>;
    rawAcquireError?: Error;
  } = {},
) {
  ctl.controller = { v22Capable: true, v23Capable: true, dv: 170, clockCalibrated: true };
  ctl.hostNs = 1_000_000_000n;
  ctl.trajectories.length = 0;
  ctl.openError = null;
  ctl.openGate = ctl.startGate = ctl.startGateAt = null;
  ctl.captureSnapshot = null;
  ctl.events.length = 0;
  ctl.triggerOn.length = 0;
  ctl.triggerOff.length = 0;
  ctl.reports.length = 0;
  ctl.wirings.length = 0;
  ctl.workers.length = 0;
  ctl.sendParamsError = null;
  ctl.decoderSpawnFailure=opts.decoderSpawnFailure??null;
  ctl.spawnFailure = null;
  ctl.positionUpdates = 0;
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
  const flipSeam = makeFlipSeam();
  const broker = {
    advertise: () => 1,
    connect: vi.fn((id: string) => ({
      shmName: `/fv.${id}`,
      // The broker's record (width 80) differs from cameraPipeSpec's (64): the flip
      // pipe must be advertised with the BROKER's.
      spec: {
        id,
        width: 80,
        height: 48,
        channels: 4,
        bytesPerFrame: 80 * 48 * 4,
      },
    })),
    disconnect: vi.fn(() => 0),
    drop: () => {},
  };
  const undistortSeam = {
    advertised: [] as string[],
    attached: [] as Array<{ src: string; id: string; homography: boolean }>,
    detached: [] as string[],
    unadvertised: [] as string[],
    advertise: (spec: { id: string }) => {
      undistortSeam.advertised.push(spec.id);
      return 1;
    },
    unadvertise: (id: string) => void undistortSeam.unadvertised.push(id),
    attach: (src: string, id: string, o: { homography?: boolean }) =>
      void undistortSeam.attached.push({
        src,
        id,
        homography: o.homography === true,
      }),
    detach: (id: string) => void undistortSeam.detached.push(id),
  };
  const rawPipes = { acquire: () => {
    if (opts.rawAcquireError) throw opts.rawAcquireError;
    return { release: () => {} };
  } };
  const session = mirrorLinkSession(
    broker as never,
    undistortSeam as never,
    rawPipes as never,
    {
      advertise: () => 1,
      unadvertise() {},
      attach() {},
      steer() {},
      detach() {},
    },
    {
      advertise: () => 1,
      unadvertise() {},
      attach() {},
      retune() {},
      detach() {},
    },
    undefined,
    flipSeam,
  );
  const [serverEp, clientEp] = createEndpointPair();
  const server = new Channel(serverEp);
  const client = new Channel(clientEp);
  session.attach(server);
  const tele: Record<string, any> = {};
  const state: Record<string, any> = {};
  client.on(topic.telemetry("mirror-link"), (patch: Record<string, unknown>) => {
    const ring = "ring" in patch ? mergeDecoderEyes(tele.ring ?? { L: null, R: null }, patch.ring as any) : undefined;
    Object.assign(tele, patch);
    if (ring) tele.ring = ring;
  });
  client.on(topic.decoder("mirror-link"), ({ id, eyes }) => {
    tele.ring = mergeDecoderEyes(tele.ring ?? { L: null, R: null }, eyes);
    client.emit(topic.decoderAck("mirror-link"), { id });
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
  await settle(30);
  const call = <T = unknown>(cmd: string, arg?: unknown) =>
    client.request<T>(topic.command("mirror-link", cmd), arg);
  const setState = async (key: string, value: unknown) => {
    client.emit(topic.setState("mirror-link"), { key, value });
    await settle();
  };
  /** Run the pacer up to the next telemetry emit. */
  const tick = async (ms = 40) => {
    perfNow += ms;
    ctl.hostNs = BigInt(Math.round(perfNow * 1e6));
    ctl.pacerTick?.();
    await settle();
  };
  const traj = () => [...ctl.trajectories].reverse().find(t=>t.state === "running") ?? ctl.trajectories.at(-1)!;
  return {
    session,
    server,
    client,
    tele,
    state,
    call,
    setState,
    tick,
    traj,
    triple,
    flipSeam,
    broker,
    undistortSeam,
  };
}

beforeEach(() => {
  ctl.preferences = {};
  ctl.intrinsicFov = {};
  perfNow = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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
  it("authors a custom left period independently of a triangle right and clears back to the preset", async () => {
    const h = await harness({ state: { scan_mode: "triangle", rectify: false,
      decoder_eyes: { L: { enabled: true, view: "off" }, R: { enabled: false, view: "off" } } } });
    await h.setState("scan_synced", false);
    const shape = { version: 1, frame: "wide-angular-offset", units: "rad", periodUs: 80003,
      dc: { x: 0, y: 0 }, harmonics: [{ k: 1, cos: { x: 0.01, y: 0 }, sin: { x: 0, y: 0.005 } }] };
    await h.call("setFourierScan", { shape, side: "L" });
    expect(h.state.scan_profiles.L.scan_fourier).toEqual(shape);
    expect(h.state.scan_profiles.R.scan_fourier).toBeNull();
    expect(await h.call("startScan")).toBe(true);
    expect(ctl.trajectories[0]!.spec.periodUs).toBe(80003);
    expect(ctl.trajectories[0]!.spec.markers).toHaveLength(1);
    expect(ctl.trajectories[1]!.spec.periodUs).toBe(200000);
    expect(ctl.trajectories[1]!.spec.markers).toHaveLength(2);
    expect(h.session.state.flipPipes.L).toBeNull();
    expect(h.session.state.flipPipes.R).not.toBeNull();
    expect(h.tele.scan_eyes.L.compilation.authoring).toBe("fourier-v1");
    expect(h.tele.ring.L?.grid?.reason).toContain("Custom Fourier paths are not supported");
    await h.call("setFourierScan", { shape: null, side: "L" });
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(h.state.scan_fourier).toBeNull();
    expect(h.traj().spec.periodUs).toBe(200000);
  });

  it("aims each voltage pad independently and restores shared targeting on wide steer", async () => {
    const h = await harness();
    await h.setState("scan_amp", 0);
    await h.call("steerEye", { side: "L", pos: { x: 12, y: -8 } });
    await h.call("steerEye", { side: "R", pos: { x: -15, y: 9 } });
    await h.call("startScan");
    expect(h.traj().spec.samples[0]!.left.x).toBeCloseTo(12);
    expect(h.traj().spec.samples[0]!.left.y).toBeCloseTo(-8);
    expect(h.traj().spec.samples[0]!.right.x).toBeCloseTo(-15);
    expect(h.traj().spec.samples[0]!.right.y).toBeCloseTo(9);
    await h.call("stopScan");
    await h.call("steer", { x: 0, y: 0 });
    await h.call("startScan");
    expect(h.traj().spec.samples[0]!.left).toEqual({ x: 1, y: -2 });
    expect(h.traj().spec.samples[0]!.right).toEqual({ x: -1, y: 2 });
  });

  it("releases a partially built vergence chain and can engage again", async () => {
    const h = await harness();
    ctl.spawnFailure = "win/mirror-link/match/R";
    const connected = h.broker.connect.mock.calls.length, disconnected = h.broker.disconnect.mock.calls.length;
    expect(await h.call("startVergence")).toBe(false);
    expect(ctl.workers.filter(w => w.init.meterName?.includes("/match/"))).toHaveLength(0);
    expect(h.broker.disconnect.mock.calls.length - disconnected).toBe(h.broker.connect.mock.calls.length - connected);
    ctl.spawnFailure = null;
    expect(await h.call("startVergence")).toBe(true);
    expect(ctl.workers.filter(w => w.init.meterName?.includes("/match/"))).toHaveLength(2);
  });

  it("keeps independent eye centers unchanged when manual vergence engages", async () => {
    const h = await harness();
    await h.setState("scan_amp", 0);
    await h.call("steerEye", { side: "L", pos: { x: 12, y: -8 } });
    await h.call("steerEye", { side: "R", pos: { x: -15, y: 9 } });
    await h.call("startVergence");
    await h.call("startScan");
    expect(h.traj().spec.samples[0]!.left.x).toBeCloseTo(12);
    expect(h.traj().spec.samples[0]!.left.y).toBeCloseTo(-8);
    expect(h.traj().spec.samples[0]!.right.x).toBeCloseTo(-15);
    expect(h.traj().spec.samples[0]!.right.y).toBeCloseTo(9);
  });

  it("clears independent eye adjustments on session exit", async () => {
    const h = await harness();
    await h.setState("scan_amp", 0);
    await h.call("steerEye", { side: "L", pos: { x: 12, y: -8 } });
    h.session.unsubscribe(h.server);
    await settle(30);
    h.session.subscribe(h.server);
    await settle(30);
    await h.call("startScan");
    expect(h.traj().spec.samples[0]!.left).toEqual({ x: 1, y: -2 });
    expect(h.traj().spec.samples[0]!.right).toEqual({ x: -1, y: 2 });
  });

  it("restores and persists exposure delay across sessions", async () => {
    ctl.preferences = { scan_exposure_delay_us: 3500 };
    const h = await harness();
    expect(h.session.state.scan_exposure_delay_us).toBe(3500);
    await h.setState("scan_exposure_delay_us", 7200);
    expect(ctl.preferences.scan_exposure_delay_us).toBe(7200);
    h.session.unsubscribe(h.server);
    await settle(30);
    const next = await harness();
    expect(next.session.state.scan_exposure_delay_us).toBe(7200);
  });

  it("delays only exposures beyond the mirror period without shortening them", async () => {
    const h = await harness();
    await h.setState("scan_hz", 50);
    await h.setState("scan_exposure_delay_us", 3000);
    await h.call("startScan");
    expect(h.traj().spec.samples[0]!.tOffsetUs).toBe(0);
    expect(h.traj().spec.markers).toEqual([
      { tOffsetUs: 3000, pulseUs: 19000, cameras: ["R"] },
    ]);
  });

  it("ellipse: 128 exact-chain samples over T, one L+R marker from the window", async () => {
    const h = await harness();
    await h.call("steer", { x: 20, y: -10 });
    await h.setState("scan_axis_deg", 30);
    await h.setState("scan_ratio", 0.5);
    await h.setState("scan_window", [0.1, 0.6]);
    expect(await h.call("startScan")).toBe(true);
    const spec = h.traj().spec;
    expect(h.traj().name).toBe("mirror-link-R");
    expect(spec.periodUs).toBe(100_000);
    expect(spec.step).toBe(false);
    expect(spec.samples).toHaveLength(128);
    expect(spec.markers).toEqual([
      { tOffsetUs: 10_000, pulseUs: 50_000, cameras: ["R"] },
    ]);
    // Every sample IS voltsFor(anglesAt(offset)) — no linearization.
    const center = { x: 0.02, y: -0.01 };
    for (const k of [0, 17, 64, 127]) {
      const sample = spec.samples[k]!;
      const want = chainVolts(center, patternOffset("ellipse", sample.tOffsetUs / spec.periodUs, 30, 0.5, 0.5));
      expect(spec.samples[k]!.left.x).toBeCloseTo(want.left.x, 9);
      expect(spec.samples[k]!.left.y).toBeCloseTo(want.left.y, 9);
      expect(spec.samples[k]!.right.x).toBeCloseTo(want.right.x, 9);
      expect(spec.samples[k]!.right.y).toBeCloseTo(want.right.y, 9);
    }
  });

  it("triangle: 2T period, calibrated ramp samples, rising + falling markers", async () => {
    const h = await harness({
      state: { scan_mode: "triangle", tri_window_sync: false },
    });
    await h.setState("tri_window_rise", [0.1, 0.9]);
    await h.setState("tri_window_fall", [0.2, 0.5]);
    expect(await h.call("startScan")).toBe(true);
    const spec = h.traj().spec;
    expect(spec.periodUs).toBe(patternPeriodUs("triangle", 10));
    expect(spec.samples).toHaveLength(128);
    expect(spec.samples[64]!.tOffsetUs).toBe(sweepUs(10));
    expect(spec.samples[32]!.tOffsetUs).toBe(sweepUs(10) / 2);
    const want0 = chainVolts(
      { x: 0, y: 0 },
      { x: (-0.5 * Math.PI) / 180, y: 0 },
    );
    expect(spec.samples[0]!.left.x).toBeCloseTo(want0.left.x, 9);
    expect(spec.markers).toEqual([
      { tOffsetUs: 10_000, pulseUs: 80_000, cameras: ["R"] },
      { tOffsetUs: 120_000, pulseUs: 30_000, cameras: ["R"] },
    ]);
  });

  it("starts at an EXPLICIT host instant (now + the lead)", async () => {
    const h = await harness();
    await h.call("startScan");
    expect(h.traj().startedAt).toBe(ctl.hostNs + 50_000_000n);
  });
});

describe("start / stop", () => {
  it("refuses without a v2.2 controller and touches no camera", async () => {
    const h = await harness();
    ctl.controller = { v22Capable: false, dv: 170 };
    expect(await h.call("startScan")).toBe(false);
    await settle();
    expect(h.tele.scan_blocked).toBe("controller firmware >= 2.3.0 required");
    expect(ctl.trajectories).toHaveLength(0);
    expect(ctl.triggerOn).toEqual([]);
    ctl.controller = null;
    expect(await h.call("startScan")).toBe(false);
    await settle();
    expect(h.tele.scan_blocked).toBe("no controller connected");
  });

  it("programs both cameras (trigger + TriggerWidth/LevelHigh) and restores them verbatim", async () => {
    const h = await harness();
    const L = h.triple.leases.L.camera;
    const before = {
      ...L.features,
      exposure: L.exposure,
      auto: L.exposure_auto,
      fre: L.frame_rate_enable,
    };
    expect(await h.call("startScan")).toBe(true);
    await settle();
    expect(ctl.triggerOn).toEqual(["SL", "SR"]);
    expect(L.features.ExposureMode).toBe("TriggerWidth");
    expect(L.features.TriggerActivation).toBe("LevelHigh");
    expect(L.exposure_auto).toBe("Off");
    expect(L.frame_rate_enable).toBe(false);
    expect(h.tele.scan).toMatchObject({
      mode: "ellipse",
      hz: 10,
      period_us: 100_000,
      windows: [{ t_offset_us: 0, pulse_us: 95_000 }],
      exposure_mode: "TriggerWidth",
      exposure_us: { L: 0, R: 0 },
      mismatch: false,
    });
    expect(h.tele.scan_blocked).toBeNull();
    await h.call("stopScan");
    await settle();
    expect(h.traj().stops).toBeGreaterThan(0);
    expect(ctl.trajectories.every(t=>t.closes===1)).toBe(true);
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
    expect({
      ...L.features,
      exposure: L.exposure,
      auto: L.exposure_auto,
      fre: L.frame_rate_enable,
    }).toEqual({
      ...before,
      TriggerMode: "Off",
    });
    expect(h.tele.scan).toBeNull();
  });

  it("refuses and restores when the trajectory cannot open", async () => {
    const h = await harness();
    ctl.openError = new Error("firmware REJ");
    expect(await h.call("startScan")).toBe(false);
    await settle();
    expect(h.tele.scan_blocked).toMatch(
      /trajectory start failed: firmware REJ/,
    );
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
    expect(h.triple.leases.R.camera.features.ExposureMode).toBe("Timed");
  });

  it("the pacer slews the idle pose but never pushes while the trajectory runs", async () => {
    const h = await harness();
    await h.tick(1);
    const idle = ctl.positionUpdates;
    expect(idle).toBeGreaterThan(0);
    await h.call("startScan");
    for (let i = 0; i < 5; i++) await h.tick(1);
    expect(ctl.positionUpdates).toBe(idle);
    await h.call("stopScan");
    await h.tick(1);
    expect(ctl.positionUpdates).toBe(idle + 1);
  });

  it("stops (and says why) when the controller detaches the run", async () => {
    const h = await harness();
    await h.call("startScan");
    h.traj().setState("detached");
    await settle(30);
    expect(h.tele.scan).toBeNull();
    expect(h.tele.scan_blocked).toMatch(/controller disconnected/);
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
  });

  it("tells a Start refusal from a stop: kind refused / stopped, a start clears both", async () => {
    const h = await harness();
    expect(h.tele.scan_blocked_kind).toBeNull();
    const c = ctl.controller;
    ctl.controller = null;
    expect(await h.call("startScan")).toBe(false);
    await settle();
    expect(h.tele.scan_blocked).toBe("no controller connected");
    expect(h.tele.scan_blocked_kind).toBe("refused");
    ctl.controller = c;
    expect(await h.call("startScan")).toBe(true);
    await settle();
    expect(h.tele.scan_blocked).toBeNull();
    expect(h.tele.scan_blocked_kind).toBeNull();
    h.traj().setState("ready"); // the MCU ended the run
    await settle(30);
    expect(h.tele.scan).toBeNull();
    expect(h.tele.scan_blocked).toBe(
      "R scan ended: ready",
    );
    expect(h.tele.scan_blocked_kind).toBe("stopped");
    await h.call("stopScan");
    await settle();
    expect(h.tele.scan_blocked).toBeNull();
    expect(h.tele.scan_blocked_kind).toBeNull();
  });

  it("uses Timed only on the eye whose model lacks TriggerWidth", async () => {const h=await harness({state:{scan_mode:"triangle",tri_window_sync:false}});h.triple.leases.R.camera.modes.splice(1);await h.setState("tri_window_rise",[0.1,0.9]);await h.setState("tri_window_fall",[0.2,0.5]);expect(await h.call("startScan")).toBe(true);expect(h.triple.leases.L.camera.features.ExposureMode).toBe("TriggerWidth");expect(h.tele.scan_eyes.R.exposure_mode).toBe("Timed");expect(h.tele.scan.exposure_us).toEqual({L:0,R:80000});expect(h.tele.scan_eyes.R.windows).toEqual([{t_offset_us:10000,pulse_us:80000,sweep:"rise"},{t_offset_us:115000,pulse_us:80000,sweep:"fall"}]);expect(ctl.trajectories[0]!.spec.markers!.map(m=>m.pulseUs)).toEqual([80000,30000]);await h.setState("tri_window_rise",[0.1,0.6]);await vi.advanceTimersByTimeAsync(200);await settle();expect(h.triple.leases.R.camera.exposure).toBe(50000);expect(h.traj().spec.markers!.map(m=>m.pulseUs)).toEqual([50000,50000]);});

  it("Timed: a falling END edit that leaves the spec identical still re-judges the windows", async () => {
    const h = await harness({
      state: { scan_mode: "triangle", tri_window_sync: false },
    });
    h.triple.leases.R.camera.modes.splice(1); // R: Timed only
    await h.setState("tri_window_rise", [0.1, 0.5]);
    await h.setState("tri_window_fall", [0.1, 0.5]);
    await h.call("startScan");
    await settle();
    expect(h.tele.scan_eyes.R.exposure_mode).toBe("Timed");
    expect(h.tele.scan.mismatch).toBe(false);
    // Every marker carries marker 0's pulse and the falling START is unmoved,
    // so the MCU spec does not change — no restart goes out — but the
    // REQUESTED windows now differ: the Timed mismatch must say so.
    await h.setState("tri_window_fall", [0.1, 0.8]);
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(h.tele.scan.mismatch).toBe(true);
    expect(h.tele.scan.mismatch_reason).toBe(
      "unequal windows: Timed exposure gives both the rising window's length",
    );
    // ...and back to equal clears it, again without a restart.
    perfNow += 200; // past the restart throttle
    await h.setState("tri_window_fall", [0.1, 0.5]);
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(h.tele.scan.mismatch).toBe(false);
    expect(h.tele.scan.mismatch_reason).toBeNull();
  });

  it("Timed: an exposure clamped past the slope runs into the next trigger → clamped + named", async () => {
    const h = await harness({
      modes: ["Timed"],
      state: { scan_mode: "triangle" },
    });
    for (const side of ["L", "R"] as const)
      Object.defineProperty(h.triple.leases[side].camera, "exposure_range", {
        value: { min: 120_000, max: 30e6 },
      });
    await h.setState("tri_window_rise", [0.1, 0.2]);
    expect(await h.call("startScan")).toBe(true);
    await settle();
    const T = sweepUs(10);
    // 120 ms > T: each marker starts at its slope and is clamped at the next.
    expect(h.tele.scan.windows).toEqual([
      { t_offset_us: 0, pulse_us: T, sweep: "rise" },
      { t_offset_us: T, pulse_us: T, sweep: "fall" },
    ]);
    expect(h.tele.scan.mismatch_reason).toBe(
      "Timed exposure clamped to the camera's exposure range; " +
        "Timed exposure would run into the next trigger; " +
        // the touching edges leave no flip gap at all
        "exposure windows too close for reliable flipping at this frequency",
    );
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
    await h.setState("scan_window", [0, 0.5]); // 50 ms → 20 fps ≥ 10 Hz
    expect(await h.call("startScan")).toBe(true);
    await settle();
    expect(h.tele.scan.exposure_us).toEqual({ L: 50_000, R: 50_000 });
    expect(h.tele.scan.mismatch).toBe(false);
  });

  it("the readout check uses SensorReadoutTime when readable", async () => {
    // 500 fps → 2 ms by the frame rate; the node says 30 ms. Ends at 0.95 T
    // and T + 0.2 T → 25 ms apart.
    const h = await harness({
      maxFps: 500,
      state: { scan_mode: "triangle", tri_window_sync: false },
    });
    h.triple.leases.R.camera.features.SensorReadoutTime = "30000";
    await h.setState("tri_window_rise", [0.05, 0.95]);
    await h.setState("tri_window_fall", [0.05, 0.2]);
    await h.call("startScan");
    await settle();
    expect(h.tele.scan.mismatch_reason).toBe(
      "exposures closer than the sensor readout",
    );
    // Without the node the 2 ms of 1 / 500 fps passes.
    const u = await harness({
      maxFps: 500,
      state: { scan_mode: "triangle", tri_window_sync: false },
    });
    await u.setState("tri_window_rise", [0.05, 0.95]);
    await u.setState("tri_window_fall", [0.05, 0.2]);
    await u.call("startScan");
    await settle();
    expect(u.tele.scan.mismatch).toBe(false);
  });

  it("TriggerWidth keeps each marker's own pulse (no mismatch)", async () => {
    const h = await harness({
      state: { scan_mode: "triangle", tri_window_sync: false },
    });
    await h.setState("tri_window_rise", [0.1, 0.9]);
    await h.setState("tri_window_fall", [0.2, 0.5]);
    await h.call("startScan");
    await settle();
    expect(h.traj().spec.markers!.map((m) => m.pulseUs)).toEqual([
      80_000, 30_000,
    ]);
    expect(h.tele.scan.mismatch).toBe(false);
    expect(h.tele.scan.mismatch_reason).toBeNull();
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

  it("mismatch: trigger rate above either fovea's maximum frame rate (scan still runs)", async () => {
    const h = await harness();
    // The configured exposure reduces the rate below the attach-time ceiling.
    h.triple.leases.R.camera.frame_rate_range = { min: 1, max: 8 };
    expect(await h.call("startScan")).toBe(true); // 10 Hz > 8 fps
    await settle();
    expect(h.tele.scan.mismatch).toBe(true);
    expect(h.tele.scan.mismatch_reason).toBe(
      "trigger rate above the camera's maximum frame rate; exposures closer than the sensor readout",
    );
    expect(ctl.reports.some((r) => r.includes("maximum frame rate"))).toBe(
      true,
    );
  });

  it("mismatch: triangle exposures closer end-to-end than the sensor readout", async () => {
    // 30 fps max → 33.3 ms readout; ends at 0.95 T and T + 0.2 T → 25 ms apart.
    const h = await harness({
      maxFps: 30,
      state: { scan_mode: "triangle", tri_window_sync: false },
    });
    await h.setState("tri_window_rise", [0.05, 0.95]);
    await h.setState("tri_window_fall", [0.05, 0.2]);
    await h.call("startScan");
    await settle();
    expect(h.tele.scan.mismatch_reason).toBe(
      "exposures closer than the sensor readout",
    );
    // Spread them and the restart clears it.
    await h.setState("tri_window_fall", [0.05, 0.6]);
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(h.tele.scan.mismatch).toBe(false);
    expect(h.tele.scan.mismatch_reason).toBeNull();
  });

  it("refuses until the controller clock is calibrated, touching no camera", async () => {
    const h = await harness();
    ctl.controller!.clockCalibrated = false;
    expect(await h.call("startScan")).toBe(false);
    await settle();
    expect(h.tele.scan_blocked).toBe("controller clock not calibrated yet");
    expect(ctl.trajectories).toHaveLength(0);
    expect(ctl.triggerOn).toEqual([]);
    ctl.controller!.clockCalibrated = true;
    expect(await h.call("startScan")).toBe(true);
  });

  it("a throwing flip retire still restores the cameras", async () => {
    const h = await harness({ state: { scan_mode: "triangle" } });
    await h.call("startScan");
    h.flipSeam.detach = () => {
      throw new Error("native detach failed");
    };
    await h.call("stopScan");
    await settle();
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
    expect(h.triple.leases.L.camera.features.ExposureMode).toBe("Timed");
    expect(h.tele.scan).toBeNull();
    expect(h.state.flipPipes).toEqual({ L: null, R: null });
    expect(
      ctl.reports.some((r) => r.includes("flip pipe retire incomplete")),
    ).toBe(true);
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

describe("period change", () => {
  it("scan_hz while active: stop → rebuild → start, keeping the camera config", async () => {
    const h = await harness();
    await h.call("startScan");
    const first = h.traj();
    await h.setState("scan_hz", 20);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(first.closes).toBe(1);
    expect(ctl.trajectories).toHaveLength(4);
    expect(h.traj().spec.periodUs).toBe(50_000);
    expect(h.traj().state).toBe("running");
    expect(ctl.triggerOn).toEqual(["SL", "SR"]); // not re-armed
    expect(ctl.triggerOff).toEqual([]);
    expect(h.tele.scan.hz).toBe(20);
  });

  it("coalesces a burst of rate edits into one throttled restart", async () => {
    const h = await harness();
    await h.call("startScan");
    for (const hz of [20, 21, 22]) await h.setState("scan_hz", hz);
    await settle(30);
    expect(ctl.trajectories).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(ctl.trajectories).toHaveLength(4);
    expect(h.tele.scan.hz).toBe(22);
  });

  it("scan_mode while active: restarts into the triangle and builds the flip pipes", async () => {
    const h = await harness();
    await h.call("startScan");
    expect(h.flipSeam.attached).toHaveLength(0);
    await h.setState("scan_mode", "triangle");
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(ctl.trajectories).toHaveLength(4);
    expect(h.traj().spec.periodUs).toBe(200_000);
    expect(h.flipSeam.attached.map((a) => a.id)).toEqual([
      "camera/SL/convert/flip",
      "camera/SR/convert/flip",
    ]);
    await h.setState("scan_mode", "ellipse");
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(h.flipSeam.detached).toEqual([
      "camera/SL/convert/flip",
      "camera/SR/convert/flip",
    ]);
    expect(h.state.flipPipes).toEqual({ L: null, R: null });
  });
});

describe("triangle window sync", () => {
  it("mirrors every rising write into the falling window; sync-on copies once", async () => {
    const h = await harness({ state: { scan_mode: "triangle" } });
    await h.setState("tri_window_rise", [0.2, 0.7]);
    expect(h.state.tri_window_fall).toEqual([0.2, 0.7]);
    await h.setState("tri_window_fall", [0.1, 0.3]); // snapped back while synced
    expect(h.state.tri_window_fall).toEqual([0.2, 0.7]);
    await h.setState("tri_window_sync", false);
    await h.setState("tri_window_fall", [0.1, 0.3]);
    expect(h.session.state.tri_window_fall).toEqual([0.1, 0.3]);
    await h.setState("tri_window_rise", [0.3, 0.6]);
    expect(h.session.state.tri_window_fall).toEqual([0.1, 0.3]);
    await h.setState("tri_window_sync", true);
    expect(h.state.tri_window_fall).toEqual([0.3, 0.6]);
  });

  it("clamps a window past WINDOW_MAX and writes it back", async () => {
    const h = await harness();
    await h.setState("scan_window", [0.5, 1]);
    expect(h.state.scan_window).toEqual([0.5, 0.95]);
  });
});

describe("triangle flip", () => {
  it("keeps triangle flip identity when delay wraps the falling trigger", async () => {
    const h = await harness({ state: { scan_mode: "triangle", rectify: false } });
    await h.setState("scan_exposure_delay_us", 100000);
    await h.call("startScan");
    expect(h.traj().spec.markers!.map(m => m.tOffsetUs)).toEqual([105000, 5000]);
    h.traj().push({ marker: 0, status: "OK", tExposure: 5n });
    h.traj().push({ marker: 1, status: "OK", tExposure: 9n });
    expect(h.flipSeam.pools["camera/SR/convert/flip"]!.map(a => a.flip)).toEqual([false, true]);
    await h.call("stopScan");
  });

  it("builds one flip pipe per eye, pushes OK anchors, retires on stop", async () => {
    const h = await harness({
      state: { scan_mode: "triangle", ring_reader: true, rectify: false },
    });
    expect(h.broker.connect).toHaveBeenCalledWith("camera/SL/convert");
    await h.call("startScan");
    await settle();
    const T = sweepUs(10);
    // Default windows [0.05, 0.95]: the EDGE gap between the two markers is
    // 0.1 T (rising end 0.95 T → falling start 1.05 T) → 0.04 T.
    const tol = BigInt(0.04 * T * 1000);
    expect(h.flipSeam.attached).toEqual([
      {
        src: "camera/SL/convert",
        id: "camera/SL/convert/flip",
        toleranceNs: tol,
        anchorFrom: "controller/trajectory",
      },
      {
        src: "camera/SR/convert",
        id: "camera/SR/convert/flip",
        toleranceNs: tol,
        anchorFrom: "controller/trajectory",
      },
    ]);
    // Advertised with the BROKER's record of the source pipe.
    expect(h.flipSeam.advertised).toEqual([
      { id: "camera/SL/convert/flip", width: 80 },
      { id: "camera/SR/convert/flip", width: 80 },
    ]);
    expect(h.state.flipPipes).toEqual({
      L: "camera/SL/convert/flip",
      R: "camera/SR/convert/flip",
    });
    // The ring reader re-bound to the flip pipes.
    expect(h.broker.connect).toHaveBeenCalledWith("camera/SL/convert/flip");
    const decoders=ctl.workers.filter(w=>w.init.meterName?.includes("/chip-decoder/"));
    expect(decoders).toHaveLength(2);
    expect(decoders.map(w=>w.init.pipes.map(p=>p.role))).toEqual([["L"],["R"]]);
    // Graph rows are the brick's NATIVE ones (anchorFrom names the trajectory
    // input) — the session registers none.
    expect(
      ctl.wirings.flatMap((w) => w.nodes).some((n) => n.kind === "flip"),
    ).toBe(false);
    expect(
      ctl.wirings.some((w) =>
        (w.edges as Array<{ to: string }>).some((e) => e.to.endsWith("/flip")),
      ),
    ).toBe(false);
    await h.tick();
    expect(h.tele.perf.trajectory.flip_tolerance_us).toBe(0.04 * T);
    // OK pushes → anchors carrying BOTH exposure edges (falling = marker 1 =
    // flip; the pulse is that marker's: 0.9 T); failed ones → none.
    for(const t of ctl.trajectories){
      t.push({marker:0,status:"OK",tExposure:5n});
      t.push({marker:1,status:"OK",tExposure:9n});
      t.push({marker:1,status:"STROBE_TIMEOUT",tExposure:11n});
    }
    expect(h.flipSeam.pools["camera/SL/convert/flip"]).toEqual([
      { tStart: 5n, tEnd: 5n + 90_000_000n, flip: false },
      { tStart: 9n, tEnd: 9n + 90_000_000n, flip: true },
    ]);
    expect(h.flipSeam.pools["camera/SR/convert/flip"]).toHaveLength(2);
    await h.call("stopScan");
    await settle();
    expect(h.flipSeam.detached).toEqual([
      "camera/SL/convert/flip",
      "camera/SR/convert/flip",
    ]);
    expect(h.flipSeam.unadvertised).toEqual([
      "camera/SL/convert/flip",
      "camera/SR/convert/flip",
    ]);
    expect(h.state.flipPipes).toEqual({ L: null, R: null });
    expect(
      ctl.wirings.flatMap((w) => w.nodes).some((n) => n.kind === "flip"),
    ).toBe(false);
    // ...and the reader is back on the raw pipes.
    expect(h.broker.connect.mock.calls.at(-1)![0]).toMatch(
      /^camera\/S[LR]\/convert$/,
    );
  });

  it("builds nothing in ellipse mode", async () => {
    const h = await harness({ state: { ring_reader: true } });
    await h.call("startScan");
    h.traj().push({ marker: 0, status: "OK", tExposure: 5n });
    expect(h.flipSeam.attached).toHaveLength(0);
    expect(h.state.flipPipes ?? { L: null, R: null }).toEqual({
      L: null,
      R: null,
    });
  });

  it("tightens the tolerance when the windows bring the markers close", async () => {
    const h = await harness({
      state: { scan_mode: "triangle", tri_window_sync: false },
    });
    await h.setState("tri_window_rise", [0.9, 0.95]);
    await h.setState("tri_window_fall", [0, 0.5]);
    await h.call("startScan");
    await settle();
    // Rising ends at 0.95 T, falling starts at T: a 0.05 T EDGE gap → 0.02 T.
    expect(h.flipSeam.attached[0]!.toleranceNs).toBe(
      BigInt(Math.round(0.4 * 0.05 * sweepUs(10) * 1000)),
    );
  });

  it("warns once when falling frames beat their marker push (unmatched)", async () => {
    const h = await harness({ state: { scan_mode: "triangle" } });
    await h.call("startScan");
    await h.tick();
    h.flipSeam.probes["camera/SL/convert/flip"] = {
      frames: 40,
      flipped: 10,
      unmatched: 5,
    };
    perfNow += 600;
    await h.tick();
    expect(h.tele.perf.trajectory.unmatched).toEqual({ L: 5, R: 0 });
    expect(h.tele.perf.trajectory.flipped).toEqual({ L: 10, R: 0 });
    expect(
      ctl.reports.filter((r) => r.includes("before their marker push")),
    ).toHaveLength(1);
    h.flipSeam.probes["camera/SL/convert/flip"] = {
      frames: 80,
      flipped: 20,
      unmatched: 15,
    };
    perfNow += 600;
    await h.tick();
    expect(
      ctl.reports.filter((r) => r.includes("before their marker push")),
    ).toHaveLength(1);
  });

  it("tolerance floor 1 ms; floor above the 0.45 × edge-gap cap → mismatch, scan runs", async () => {
    // 50 Hz: T = 20 ms. Rising [0.8, 0.88] ends at 17.6 ms, falling starts at
    // T: a 2.4 ms EDGE gap → 0.96 ms, floored to 1 ms (the cap is 1.08 ms).
    const h = await harness({
      maxFps: 500,
      state: { scan_mode: "triangle", tri_window_sync: false, scan_hz: 50 },
    });
    await h.setState("tri_window_rise", [0.8, 0.88]);
    await h.setState("tri_window_fall", [0, 0.5]);
    expect(await h.call("startScan")).toBe(true);
    await settle();
    expect(h.flipSeam.attached[0]!.toleranceNs).toBe(1_000_000n);
    expect(h.tele.scan.mismatch).toBe(false);
    // The round-1 review's "OK" case: rising [0.88, 0.95] STARTS 2.4 ms before
    // the fall but ENDS 1 ms before it — cap 0.45 ms < the floor → too close;
    // the tolerance is the cap (rebuilt tighter on the restart) and mismatch
    // names it.
    await h.setState("tri_window_rise", [0.88, 0.95]);
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(h.flipSeam.attached.at(-1)!.toleranceNs).toBe(450_000n);
    expect(h.tele.scan.mismatch).toBe(true);
    expect(h.tele.scan.mismatch_reason).toBe(
      "exposure windows too close for reliable flipping at this frequency",
    );
    expect(h.tele.scan).not.toBeNull();
  });

  it("default windows at 100 Hz: a 1 ms edge gap is too close to flip reliably", async () => {
    const h = await harness({
      maxFps: 500,
      state: { scan_mode: "triangle", scan_hz: 100 },
    });
    expect(await h.call("startScan")).toBe(true);
    await settle();
    expect(h.flipSeam.attached[0]!.toleranceNs).toBe(450_000n);
    expect(h.tele.scan.mismatch_reason).toBe(
      "exposure windows too close for reliable flipping at this frequency",
    );
    // ...and at 10 Hz the same windows are fine (4 ms of a 10 ms gap).
    ctl.preferences.scan_hz = 10; // Frequency is now remembered across sessions.
    for(const p of Object.values(ctl.preferences.scan_profiles as Record<string,any>))p.scan_hz=10;
    const ok = await harness({ maxFps: 500, state: { scan_mode: "triangle" } });
    await ok.call("startScan");
    await settle();
    expect(ok.flipSeam.attached[0]!.toleranceNs).toBe(4_000_000n);
    expect(ok.tele.scan.mismatch).toBe(false);
  });

  it("a tightened tolerance widens back once the windows move apart (round-3 hysteresis)", async () => {
    // 50 Hz, T = 20 ms: rising [0.8, 0.88] → a 2.4 ms edge gap → the 1 ms floor.
    const h = await harness({
      maxFps: 500,
      state: { scan_mode: "triangle", tri_window_sync: false, scan_hz: 50 },
    });
    await h.setState("tri_window_rise", [0.8, 0.88]);
    await h.setState("tri_window_fall", [0, 0.5]);
    await h.call("startScan");
    await settle();
    expect(h.flipSeam.attached.map((a) => a.toleranceNs)).toEqual([
      1_000_000n,
      1_000_000n,
    ]);
    // Dragged close: a 1 ms edge gap → the 0.45 ms cap, too close.
    await h.setState("tri_window_rise", [0.88, 0.95]);
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(h.flipSeam.attached).toHaveLength(4);
    expect(h.flipSeam.attached.at(-1)!.toleranceNs).toBe(450_000n);
    expect(h.tele.scan.mismatch_reason).toBe(
      "exposure windows too close for reliable flipping at this frequency",
    );
    // ...and apart again: 450 µs is below the floor that fits again → wider.
    perfNow += 200;
    await h.setState("tri_window_rise", [0.8, 0.88]);
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(h.flipSeam.attached).toHaveLength(6);
    expect(h.flipSeam.attached.at(-1)!.toleranceNs).toBe(1_000_000n);
    expect(h.tele.scan.mismatch).toBe(false);
    expect(h.tele.scan.mismatch_reason).toBeNull();
    await h.tick();
    expect(h.tele.perf.trajectory.flip_tolerance_us).toBe(1000);
  });

  it("sync on: small rising-window widenings keep the bricks while the tolerance fits the cap", async () => {
    // 10 Hz defaults: a 10 ms edge gap → 4 ms (cap 4.5 ms).
    const h = await harness({
      state: { scan_mode: "triangle", ring_reader: true },
    });
    await h.call("startScan");
    await settle();
    expect(h.flipSeam.attached).toHaveLength(2);
    const workers = ctl.workers.length;
    const flipPipes = h.state.flipPipes;
    // Each widening (mirrored into the falling window) shrinks the gap by
    // 0.2 ms: caps 4.41 → 4.14 ms, all above the 4 ms in force.
    for (const start of [0.048, 0.046, 0.044, 0.042]) {
      perfNow += 200;
      await h.setState("tri_window_rise", [start, 0.95]);
      await vi.advanceTimersByTimeAsync(200);
      await settle();
    }
    expect(h.traj().spec.markers![1]!.tOffsetUs).toBe(104_200);
    expect(h.flipSeam.attached).toHaveLength(2); // no rebuild
    expect(h.flipSeam.detached).toEqual([]);
    expect(h.state.flipPipes).toBe(flipPipes);
    expect(ctl.workers.length).toBe(workers);
    expect(h.tele.scan.mismatch).toBe(false);
    await h.tick();
    expect(h.tele.perf.trajectory.flip_tolerance_us).toBe(4000);
  });

  it("buildFlips is all or nothing: the second eye's attach fails → the first retires, start refused", async () => {
    const h = await harness({ state: { scan_mode: "triangle" } });
    const attach = h.flipSeam.attach;
    h.flipSeam.attach = (src, id, o) => {
      if (id === "camera/SR/convert/flip")
        throw new Error("native attach failed");
      attach(src, id, o);
    };
    expect(await h.call("startScan")).toBe(false);
    await settle();
    expect(h.flipSeam.attached.map((a) => a.id)).toEqual([
      "camera/SL/convert/flip",
    ]);
    // The first eye's brick retired; the second never left an advertised pipe.
    expect(h.flipSeam.detached).toEqual(["camera/SL/convert/flip"]);
    expect(h.flipSeam.unadvertised).toEqual([
      "camera/SR/convert/flip",
      "camera/SL/convert/flip",
    ]);
    expect(h.state.flipPipes ?? { L: null, R: null }).toEqual({
      L: null,
      R: null,
    });
    expect(h.tele.scan_blocked).toBe(
      "trajectory start failed: native attach failed",
    );
    expect(h.tele.scan).toBeFalsy();
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
    expect(ctl.trajectories.every(t=>t.startCalls===0)).toBe(true);
    expect(ctl.trajectories).toHaveLength(0);
  });

  it("accumulates flip counters across brick rebuilds within a run; skew from the probe", async () => {
    const h = await harness({
      state: { scan_mode: "triangle", tri_window_sync: false },
    });
    await h.call("startScan");
    h.flipSeam.probes["camera/SL/convert/flip"] = {
      frames: 30,
      flipped: 10,
      unmatched: 2,
      matchedSkewNs: 41_500,
    };
    await h.tick();
    expect(h.tele.perf.trajectory.skew_us).toEqual({ L: 41.5, R: 0 });
    // A probe that matched nothing new keeps the last skew (0 is no reading).
    h.flipSeam.probes["camera/SL/convert/flip"] = {
      frames: 32,
      flipped: 10,
      unmatched: 4,
      matchedSkewNs: 0,
    };
    await h.tick();
    expect(h.tele.perf.trajectory.skew_us.L).toBe(41.5);
    // Markers closer → tighter tolerance → the bricks are rebuilt (count from 0).
    await h.setState("tri_window_rise", [0.9, 0.95]);
    await h.setState("tri_window_fall", [0, 0.5]);
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(h.flipSeam.attached).toHaveLength(4);
    h.flipSeam.probes["camera/SL/convert/flip"] = {
      frames: 5,
      flipped: 3,
      unmatched: 1,
    };
    await h.tick();
    expect(h.tele.perf.trajectory.flipped).toEqual({ L: 13, R: 0 });
    expect(h.tele.perf.trajectory.unmatched).toEqual({ L: 5, R: 0 });
    // A new run starts over.
    await h.call("stopScan");
    await h.call("startScan");
    await h.tick();
    expect(h.tele.perf.trajectory.flipped).toEqual({ L: 0, R: 0 });
    expect(h.tele.perf.trajectory.skew_us).toEqual({ L: 0, R: 0 });
  });
});

describe("telemetry", () => {
  it("publishes the path and windows in px — {0,0}/empty uncalibrated", async () => {
    const h = await harness();
    await h.setState("scan_amp", 1);
    expect(h.tele.scan_path.L).toHaveLength(48);
    expect(h.tele.scan_path_px).toHaveLength(48);
    expect(h.tele.scan_window_px).toHaveLength(1);
    await h.setState("scan_mode", "triangle");
    expect(h.tele.scan_window_px).toHaveLength(2);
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

  it("publishes scan_path_closed WITH the path: ellipse ratio > 0 only", async () => {
    const h = await harness();
    expect(h.tele.scan_path_closed).toBe(true); // the default circle
    await h.setState("scan_ratio", 0.4);
    expect(h.tele.scan_path_closed).toBe(true);
    await h.setState("scan_ratio", 0);
    expect(h.tele.scan_path_closed).toBe(false); // a line
    await h.setState("scan_ratio", 1);
    expect(h.tele.scan_path_closed).toBe(true);
    await h.setState("scan_mode", "triangle");
    expect(h.tele.scan_path_closed).toBe(false);
  });

  it("publishes the demanded scan center even at amplitude 0", async () => {
    const h = await harness();
    await h.call("steer", { x: 20, y: -10 });
    await settle();
    expect(h.tele.scan_center_px.x).toBeCloseTo(20, 9);
    expect(h.tele.scan_center_px.y).toBeCloseTo(-10, 9);
    await h.setState("scan_axis_deg", 90);
    await h.setState("scan_amp", 0);
    expect(h.tele.scan_center_px).toEqual({ x: 20, y: -10 });
  });

  it("counts pushes by status and reports exact lateness", async () => {
    const h = await harness();
    await h.call("startScan");
    const start = h.traj().startedAt!;
    // Marker 0 of cycle 2 is due at start + 2·P; 37 µs late.
    h.traj().push({
      status: "OK",
      marker: 0,
      cycle: 2,
      tTrigger: start + 200_000_000n + 37_000n,
    });
    h.traj().push({ status: "STROBE_TIMEOUT", marker: 0, cycle: 3 });
    h.traj().push({ status: "BUSY", marker: 0, cycle: 4 });
    h.traj().push({ status: "CANCELLED", marker: null });
    await h.tick();
    expect(h.tele.perf.trajectory).toEqual({
      running: true,
      pushes: { ok: 1, timeout: 1, busy: 1, other: 1 },
      lateness_us: 37,
      flipped: { L: 0, R: 0 },
      unmatched: { L: 0, R: 0 },
      skew_us: { L: 0, R: 0 },
      flip_tolerance_us: 0,
      stalled: false,
    });
  });

  it("re-bases the start when a re-ping moves the controller clock offset", async () => {
    const h = await harness();
    ctl.controller!.clockOffsetNs = 0n;
    await h.call("startScan");
    const start = h.traj().startedAt!;
    h.traj().push({
      status: "OK",
      marker: 0,
      cycle: 2,
      tTrigger: start + 200_000_000n + 9_000n,
    });
    await h.tick();
    expect(h.tele.perf.trajectory.lateness_us).toBe(9);
    // The offset moves +40 µs: later pushes read 40 µs later in host ns for
    // the same MCU instant; the scored start follows, so lateness holds.
    ctl.controller!.clockOffsetNs = 40_000n;
    h.traj().push({
      status: "OK",
      marker: 0,
      cycle: 3,
      tTrigger: start + 300_000_000n + 9_000n + 40_000n,
    });
    await h.tick();
    expect(h.tele.perf.trajectory.lateness_us).toBe(9);
  });

  it("warns once per run when no OK push arrives for two periods", async () => {
    const h = await harness();
    await h.call("startScan");
    perfNow += 150; // < 2 periods past the start (lead included)
    await h.tick(0);
    expect(
      ctl.reports.filter((r) => r.includes("no fovea exposure")),
    ).toHaveLength(0);
    perfNow += 200;
    await h.tick(0);
    perfNow += 400;
    await h.tick(0);
    expect(
      ctl.reports.filter((r) => r.includes("no fovea exposure")),
    ).toHaveLength(1);
    // ...naming the BUSY-after-a-missed-strobe case.
    expect(
      ctl.reports.some((r) =>
        r.includes(
          "a missed strobe keeps the capture engine busy past the next trigger when the gap after the window is under 5 ms",
        ),
      ),
    ).toBe(true);
  });

  it("stalled: no OK push for two periods after good ones → true at the throttle, an OK push clears it", async () => {
    const h = await harness();
    await h.call("startScan");
    const start = h.traj().startedAt!;
    const ok = (cycle: number, lateUs = 0) => {
      ctl.hostNs=BigInt(Math.round(perfNow*1e6));
      for(const t of ctl.trajectories)t.push({
        status: "OK",
        marker: 0,
        cycle,
        tTrigger: start + BigInt(cycle) * 100_000_000n + BigInt(lateUs) * 1000n,
      });
    };
    perfNow += 100;
    ok(1);
    perfNow += 100;
    ok(2);
    await h.tick(0);
    expect(h.tele.perf.trajectory.stalled).toBe(false);
    expect(h.tele.perf.trajectory.pushes.ok).toBe(4);
    // The cable comes loose: timeouts only. 2 periods (200 ms) is not yet.
    h.traj().push({ status: "STROBE_TIMEOUT", marker: 0, cycle: 3 });
    perfNow += 200;
    await h.tick(0);
    expect(h.tele.perf.trajectory.stalled).toBe(false);
    perfNow += 50;
    await h.tick(0);
    expect(h.tele.perf.trajectory.stalled).toBe(true); // republished
    perfNow += 400;
    await h.tick(0);
    expect(h.tele.perf.trajectory.stalled).toBe(true);
    // The watchdog's warning still fires exactly once.
    expect(
      ctl.reports.filter((r) => r.includes("no fovea exposure")),
    ).toHaveLength(1);
    // An OK push clears it at once (no throttle tick needed), and the
    // republish carries THAT push's lateness, not the previous one's.
    ok(9, 13);
    await settle();
    expect(h.tele.perf.trajectory.stalled).toBe(false);
    expect(h.tele.perf.trajectory.lateness_us).toBe(13);
    // ...and a stop publishes it false.
    perfNow += 1000;
    await h.tick(0);
    expect(h.tele.perf.trajectory.stalled).toBe(true);
    await h.call("stopScan");
    await settle();
    expect(h.tele.perf.trajectory.stalled).toBe(false);
  });

  it("a clock lapse mid-scan is a mismatch_reason (no stop), re-evaluated at the throttle", async () => {
    const h = await harness();
    await h.call("startScan");
    await settle();
    expect(h.tele.scan.mismatch).toBe(false);
    ctl.controller!.clockCalibrated = false;
    await h.tick();
    expect(h.tele.scan).not.toBeNull();
    expect(h.tele.scan.mismatch_reason).toBe(
      "controller clock calibration lapsed",
    );
    expect(h.traj().stops).toBe(0);
    ctl.controller!.clockCalibrated = true;
    await h.tick();
    expect(h.tele.scan.mismatch).toBe(false);
    expect(h.tele.scan.mismatch_reason).toBeNull();
  });

});

// --- lifecycle interleavings (review round 1, spec §lifecycle) ---------------

describe("lifecycle: a run ending during an await", () => {

  it("a CANCELLED push during START refuses the start and restores", async () => {
    const h = await harness();
    const g = gate();
    ctl.startGate = g.p;
    const started = h.call<boolean>("startScan");
    await settle();
    expect(h.traj().startCalls).toBe(1);
    h.traj().setState("ready");
    g.open();
    expect(await started).toBe(false);
    await settle();
    expect(h.tele.scan_blocked).toBe(
      "trajectory start failed: scan ended before start completed",
    );
    expect(h.tele.scan ?? null).toBeNull();
    expect(h.traj().closes).toBe(1);
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
  });
});

describe("lifecycle: a Stop during the commit's lane restart", () => {
  it("stops the restarted run instead of orphaning it", async () => {
    const h = await harness();
    const opened = gate(), restarted = gate();
    ctl.openGate = opened.p;
    const started = h.call<boolean>("startScan");
    await settle();
    await h.setState("scan_amp", 0.9);
    ctl.startGateAt = { index: 3, gate: restarted.p };
    opened.open();
    await vi.waitFor(() => expect(ctl.trajectories[3]?.startCalls).toBe(1));
    const stopped = h.call("stopScan");
    await settle();
    restarted.open();
    expect(await started).toBe(false);
    await stopped;
    await settle(40);
    expect(ctl.trajectories.every(t => t.state !== "running")).toBe(true);
    expect(ctl.trajectories.every(t => t.closes === 1)).toBe(true);
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
    expect(await h.call<boolean>("startScan")).toBe(true);
  });
});

describe("lifecycle: edits during a start are reconciled at the commit", () => {
  it("captures confirmed profiles and table provenance separately from a pending retune", async () => {
    const h = await harness();
    await h.call('startScan');
    const original = ctl.trajectories[0]!;
    original.push({ status: 'OK', marker: 0, frameId: 77, cycle: 3, tTrigger: 101n, tExposure: 103n });
    const before = ctl.captureSnapshot!(false, false).meta.left.mirror_link;
    expect(before.scan_profiles.L.scan_amp).toBe(0.5);
    expect(before.scan_provenance.eyes.L.trajectory_id).toBe(original.id);
    expect(before.scan_provenance.eyes.L.last_controller_observation.frame_id).toBe(77);
    const gateOpen = gate();
    ctl.openGate = gateOpen.p;
    await h.setState('scan_amp', 0.9);
    await vi.advanceTimersByTimeAsync(200);
    await settle(40);
    const pending = ctl.captureSnapshot!(false, false).meta.left.mirror_link;
    expect(pending.requested_scan_profiles.L.scan_amp).toBe(0.9);
    expect(pending.scan_profiles.L.scan_amp).toBe(0.5);
    expect(pending.pattern.amp_deg).toBe(0.5);
    expect(pending.requested_pattern.amp_deg).toBe(0.9);
    expect(pending.scan_provenance.exact_frame_match).toBe(false);
    expect(pending.scan_provenance.eyes.L.state_at_capture).toBe('awaiting-retune');
    expect(pending.scan_provenance.eyes.L.revision).toBe(before.scan_provenance.eyes.L.revision);
    const startAck = gate();
    ctl.startGate = startAck.p;
    gateOpen.open();
    await settle(40);
    await h.tick(); // refresh telemetry while START still awaits its acknowledgement
    const unconfirmed = ctl.captureSnapshot!(false, false).meta.left.mirror_link;
    expect(unconfirmed.scan_profiles.L.scan_amp).toBe(0.5);
    expect(unconfirmed.scan_eyes.L.amp_deg).toBe(0.5);
    expect(unconfirmed.scan_provenance.eyes.L.revision).toBe(before.scan_provenance.eyes.L.revision);
    startAck.open();
    await settle(80);
    const after = ctl.captureSnapshot!(false, false).meta.left.mirror_link;
    expect(after.scan_profiles.L.scan_amp).toBe(0.9);
    expect(after.scan_provenance.eyes.L.revision).toBeGreaterThan(before.scan_provenance.eyes.L.revision);
    expect(after.scan_provenance.eyes.L.trajectory_id).not.toBe(original.id);
    expect(after.scan_provenance.eyes.L.compilation.sampleCount).toBe(ctl.trajectories[2]!.spec.samples.length);
    expect(after.scan_provenance.eyes.L.last_controller_observation).toBeNull();
  });
  it('reuses calibrated voltage samples across exposure window, offset and Timed duration edits', async () => {
    const h = await harness({ modes: ['Timed'] });
    await h.call('startScan');
    let scopePublications = 0;
    h.client.on(topic.telemetry('mirror-link'), (patch: Record<string, unknown>) => { if ('scan_scope' in patch) scopePublications++; });
    await h.tick(); await h.tick();
    expect(scopePublications).toBe(0); // unchanged scope is not republished on the pacer
    const samplesL = ctl.trajectories[0]!.spec.samples, samplesR = ctl.trajectories[1]!.spec.samples;
    await h.setState('scan_window', [0.1, 0.5]);
    await vi.advanceTimersByTimeAsync(200);
    await settle(60);
    expect(ctl.trajectories[2]!.spec.samples).toBe(samplesL);
    expect(ctl.trajectories[3]!.spec.samples).toBe(samplesR);
    await h.setState('scan_exposure_delay_us', -4000);
    await vi.advanceTimersByTimeAsync(200);
    await settle(60);
    expect(ctl.trajectories[4]!.spec.samples).toBe(samplesL);
    expect(ctl.trajectories[5]!.spec.samples).toBe(samplesR);
    expect(scopePublications).toBeGreaterThan(0);
  });
  it("a geometry change while starting is swapped in right after the commit", async () => {
    const h = await harness();
    const g = gate();
    ctl.openGate = g.p;
    const started = h.call<boolean>("startScan");
    await settle();
    await h.setState("scan_amp", 0.9);
    g.open();
    expect(await started).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    const sample = h.traj().spec.samples[3]!;
    const want = chainVolts({ x: 0, y: 0 }, patternOffset("ellipse", sample.tOffsetUs / h.traj().spec.periodUs, 0, 0.9, 1));
    expect(h.traj().spec.samples[3]!.left.x).toBeCloseTo(
      want.left.x,
      9,
    );
  });

  it("a scan_hz change while starting restarts into the new period", async () => {
    const h = await harness();
    const g = gate();
    ctl.openGate = g.p;
    const started = h.call<boolean>("startScan");
    await settle();
    await h.setState("scan_hz", 20);
    g.open();
    expect(await started).toBe(true);
    await settle(40);
    expect(ctl.trajectories).toHaveLength(4);
    expect(h.traj().spec.periodUs).toBe(50_000);
    expect(h.traj().state).toBe("running");
    expect(h.tele.scan.hz).toBe(20);
  });
});

describe("lifecycle: round-2 interleavings", () => {
  it("a Timed end-edit during the start is re-timed at the commit (identical spec)", async () => {
    const h = await harness({ modes: ["Timed"] });
    const g = gate();
    ctl.openGate = g.p;
    const started = h.call<boolean>("startScan");
    await settle();
    expect(h.triple.leases.L.camera.exposure).toBe(95_000); // armed for [0, 0.95]
    await h.setState("scan_window", [0, 0.5]); // only the pulse moves
    g.open();
    expect(await started).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(h.triple.leases.L.camera.exposure).toBe(50_000);
    expect(h.triple.leases.R.camera.exposure).toBe(50_000);
    expect(h.traj().spec.markers).toEqual([
      { tOffsetUs: 0, pulseUs: 50_000, cameras: ["R"] },
    ]);
  });

  it("a gain write queued during teardown is ignored (it would land after the restore)", async () => {
    const h = await harness();
    await h.call("startScan");
    const g = gate();
    ctl.openGate = g.p;
    await h.setState("scan_amp", 0.9); // the restart parks the op chain on its open
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    h.session.unsubscribe(h.server); // teardown queues its stop + gain restore
    await settle();
    await h.setState("gain", 12); // queued AFTER the teardown op
    g.open();
    await settle(60);
    expect(h.triple.leases.L.camera.gain).toBe(3);
    expect(h.triple.leases.R.camera.gain).toBe(3);
  });

  it("a restart after the run detached aborts with the run-end reason (no re-open)", async () => {
    const h = await harness();
    await h.call("startScan");
    h.traj().state = "detached"; // the notice not delivered yet
    await h.setState("scan_hz", 20);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(ctl.trajectories).toHaveLength(2);
    expect(h.tele.scan).toBeNull();
    expect(h.tele.scan_blocked).toBe("scan update failed: controller ended the trajectory run");
    expect(h.tele.scan_blocked_kind).toBe("stopped");
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
  });

  it("a restart on a lapsed controller clock aborts", async () => {
    const h = await harness();
    await h.call("startScan");
    ctl.controller!.clockCalibrated = false;
    await h.setState("scan_hz", 20);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(ctl.trajectories).toHaveLength(2);
    expect(h.tele.scan).toBeNull();
    expect(h.tele.scan_blocked).toBe(
      "controller clock calibration lapsed — press Start once it recovers",
    );
    expect(h.tele.scan_blocked_kind).toBe("stopped");
  });

  it("a start cancelled while queued never arms the cameras", async () => {
    const h = await harness();
    const g = gate();
    ctl.openGate = g.p;
    const first = h.call<boolean>("startScan"); // parks on the open
    await settle();
    const second = h.call<boolean>("startScan"); // queued behind it
    await settle();
    const stopped = h.call("stopScan");
    await settle();
    g.open();
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    await stopped;
    await settle();
    expect(ctl.triggerOn).toEqual(["SL", "SR"]); // the first start's only
    expect(ctl.trajectories).toHaveLength(2);
  });
});

describe("lifecycle: no START after a stop or teardown was requested", () => {
  it("stopScan mid-start: the START never goes out; a later start works", async () => {
    const h = await harness();
    const g = gate();
    ctl.openGate = g.p;
    const started = h.call<boolean>("startScan");
    await settle();
    const stopped = h.call("stopScan");
    await settle();
    g.open();
    expect(await started).toBe(false);
    await stopped;
    await settle();
    expect(h.traj().startCalls).toBe(0);
    expect(h.traj().closes).toBe(1);
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
    expect(h.tele.scan_blocked).toBeNull();
    ctl.openGate = null;
    expect(await h.call("startScan")).toBe(true);
    expect(h.traj().startCalls).toBe(1);
  });

  it("teardown mid-start: no START, cameras restored", async () => {
    const h = await harness();
    const g = gate();
    ctl.openGate = g.p;
    const started = h.call<boolean>("startScan");
    await settle();
    h.session.unsubscribe(h.server);
    await settle();
    g.open();
    expect(await started).toBe(false);
    await settle(40);
    expect(h.traj().startCalls).toBe(0);
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
  });

  it("teardown during a restart takes the stop path instead of a START", async () => {
    const h = await harness();
    await h.call("startScan");
    const g = gate();
    ctl.openGate = g.p;
    await h.setState("scan_hz", 20); // restart: close, then open (parked)
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    h.session.unsubscribe(h.server);
    await settle();
    g.open();
    await settle(40);
    expect(ctl.trajectories).toHaveLength(3);
    expect(h.traj().startCalls).toBe(0);
    expect(h.traj().closes).toBe(1);
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
  });

  it("teardown with a throwing scan-stop step still disarms the cameras and restores the gain", async () => {
    const h = await harness({ state: { ring_reader: true } });
    await h.call("startScan");
    await h.setState("gain", 12);
    expect(h.triple.leases.L.camera.gain).toBe(12);
    // The reader's enable-off (`sendParams`) throws inside the scan stop.
    ctl.sendParamsError = new Error("worker gone");
    h.session.unsubscribe(h.server);
    await settle(60);
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
    expect(h.triple.leases.L.camera.features.TriggerMode).toBe("Off");
    expect(h.triple.leases.L.camera.gain).toBe(3);
    expect(h.triple.leases.R.camera.gain).toBe(3);
    expect(h.traj().closes).toBe(1);
    expect(
      ctl.reports.some(
        (r) => r.includes("ring enable failed") && r.includes("worker gone"),
      ),
    ).toBe(true);
  });

  it("teardown stops the scan BEFORE closing the idle position input", async () => {
    const h = await harness();
    await h.call("startScan");
    h.session.unsubscribe(h.server);
    await settle(40);
    const close = ctl.events.indexOf("traj-close");
    expect(close).toBeGreaterThanOrEqual(0);
    expect(close).toBeLessThan(ctl.events.indexOf("pos-close"));
    expect(ctl.triggerOff).toEqual(["SL", "SR"]);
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

describe("sawtooth + schedule phase", () => {
  const LR = ["R"];

  it("sawtooth: period T, calibrated ramp and exact Tf endpoint, one marker, no flip bricks", async () => {
    const h = await harness({
      state: { scan_mode: "sawtooth", ring_reader: true },
    });
    expect(await h.call("startScan")).toBe(true);
    await settle();
    const spec = h.traj().spec;
    expect(spec.periodUs).toBe(100_000);
    expect(spec.step).toBe(false);
    expect(spec.samples.length).toBeGreaterThan(2);
    expect(spec.samples[0]!.tOffsetUs).toBe(0);
    expect(spec.samples.at(-1)!.tOffsetUs).toBe(99_999);
    expect(spec.markers).toEqual([
      { tOffsetUs: 5_000, pulseUs: 89_999, cameras: LR },
    ]);
    expect(h.flipSeam.attached).toHaveLength(0);
    expect(h.session.state.flipPipes).toEqual({ L: null, R: null });
    expect(h.tele.scan.mode).toBe("sawtooth");
    expect(h.tele.scan_path_closed).toBe(false);
  });

  it("the Sweep Window is the sawtooth's own (saw_window): live, clamped, the triangle's untouched", async () => {
    const h = await harness({ state: { scan_mode: "sawtooth" } });
    await h.call("startScan");
    await settle();
    await h.setState("saw_window", [0.5, 2]);
    expect(h.session.state.saw_window).toEqual([0.5, 0.95]);
    expect(h.session.state.tri_window_rise).toEqual([0.05, 0.95]);
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(h.traj().spec.markers).toEqual([
      { tOffsetUs: 50_000, pulseUs: 44_999, cameras: LR },
    ]);
    // A triangle window edit does not move the sawtooth's.
    await h.setState("tri_window_rise", [0.2, 0.3]);
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(h.traj().spec.markers![0]!.tOffsetUs).toBe(50_000);
  });

  it("triangle → sawtooth while scanning restarts the run and retires the flips", async () => {
    const h = await harness({ state: { scan_mode: "triangle" } });
    await h.call("startScan");
    await settle();
    expect(h.flipSeam.attached).toHaveLength(2);
    await h.setState("scan_mode", "sawtooth");
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(ctl.trajectories).toHaveLength(4);
    expect(h.traj().spec.periodUs).toBe(100_000);
    expect(h.flipSeam.detached).toHaveLength(2);
    expect(h.session.state.flipPipes).toEqual({ L: null, R: null });
  });

  it("φ delays the common start epoch while keeping triangle exposures on their original sweep", async () => {
    const h = await harness({
      state: { scan_mode: "triangle", scan_phase: Math.PI, rectify: false },
    });
    await h.call("startScan");
    await settle();
    expect(h.traj().spec.markers).toEqual([
      { tOffsetUs: 5_000, pulseUs: 90_000, cameras: LR },
      { tOffsetUs: 105_000, pulseUs: 90_000, cameras: LR },
    ]);
    expect(h.traj().startedAt).toBe(1_150_000_000n);
    h.traj().push({ marker: 0, status: "OK", tExposure: 5n });
    h.traj().push({ marker: 1, status: "OK", tExposure: 9n });
    expect(
      h.flipSeam.pools["camera/SR/convert/flip"]!.map((a) => a.flip),
    ).toEqual([false, true]);
  });

  it("live phase edits restart a shared schedule against one reference and retain geometry/camera timing", async () => {
    const h = await harness();
    await h.call("startScan");
    const original = h.traj();
    const spec = structuredClone(original.spec);
    const windows = structuredClone(h.tele.scan_window_px);
    const ref = original.startedAt!;
    ctl.hostNs += 30_000_000n;
    await h.setState("scan_phase", Math.PI / 2);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(ctl.trajectories).toHaveLength(4);
    expect(h.traj().startedAt).toBe(ref + 125_000_000n);
    expect(h.traj().spec).toEqual(spec);
    expect(h.tele.scan_window_px).toEqual(windows);
    expect(original.closes).toBe(1);
    expect(ctl.triggerOn).toEqual(["SL", "SR"]);
    expect(ctl.triggerOff).toEqual([]);
    ctl.hostNs += 300_000_000n;
    await h.setState("scan_phase", Math.PI);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect((h.traj().startedAt! - ref) % 100_000_000n).toBe(50_000_000n);
    await h.setState("scan_phase", 0);
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect((h.traj().startedAt! - ref) % 100_000_000n).toBe(0n);
    expect(h.traj().spec).toEqual(spec);
  });

  it("wraps and persists phase in [0, 2π)", async () => {
    const h = await harness();
    await h.setState("scan_phase", 9);
    expect(h.session.state.scan_phase).toBe(9 - 2 * Math.PI);
    await h.setState("scan_phase", -1);
    expect(h.session.state.scan_phase).toBe(2 * Math.PI - 1);
    await h.setState("scan_phase", 2 * Math.PI);
    expect(h.session.state.scan_phase).toBe(0);
    expect(ctl.preferences.scan_phase).toBe(0);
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
    const h = await harness({ state: { ring_reader: true } });
    expect(h.session.state.rectify).toBe(true);
    expect(h.undistortSeam.attached.filter((a) => a.homography)).toEqual([
      { src: "camera/SL/convert", id: RECT.L, homography: true },
      { src: "camera/SR/convert", id: RECT.R, homography: true },
    ]);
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
    await settle();
    expect(ctl.hPushes).toHaveLength(4);
    expect(ctl.hPushes[2]!.h).toEqual(nominalH("L", { x: 0.02, y: -0.01 }));
    expect(ctl.hPushes[3]!.h).toEqual(nominalH("R", { x: 0.02, y: -0.01 }));
    // So does a verge.
    await h.setState("verge", 0.01);
    expect(ctl.hPushes).toHaveLength(6);
  });

  it("uncalibrated: no rectify pipes, nothing pushed", async () => {
    const h = await harness({ calibrated: false });
    expect(h.undistortSeam.attached).toHaveLength(0);
    expect(ctl.hPushes).toHaveLength(0);
    expect(h.session.state.rectifyPipes).toEqual({ L: null, R: null });
  });

  it("toggle off retires consumers first (views, then the reader); on again rebuilds", async () => {
    const h = await harness({ state: { ring_reader: true } });
    const seen: Array<{ id: string; views: unknown; reader: boolean }> = [];
    h.undistortSeam.detach = (id: string) =>
      void seen.push({
        id,
        views: { ...h.session.state.rectifyPipes },
        reader: ctl.workers.some((w) =>
          (w.init.pipes as Array<{ shmName: string }>).some(
            (p) => p.shmName === `/fv.${id}`,
          ),
        ),
      });
    await h.setState("rectify", false);
    await settle();
    expect(seen).toEqual([
      { id: RECT.L, views: { L: null, R: null }, reader: false },
      { id: RECT.R, views: { L: null, R: null }, reader: false },
    ]);
    expect(h.undistortSeam.unadvertised).toEqual([RECT.L, RECT.R]);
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

  it("triangle flips chain on the rectify pipe; toggling rectify mid-scan re-chains them on the raw pipe", async () => {
    const h = await harness({ state: { scan_mode: "triangle" } });
    await h.call("startScan");
    await settle();
    expect(h.flipSeam.attached.map((a) => a.src)).toEqual([RECT.L, RECT.R]);
    expect(h.broker.connect).toHaveBeenCalledWith(RECT.L); // its spec, read
    expect(h.state.flipPipes).toEqual({
      L: "camera/SL/convert/flip",
      R: "camera/SR/convert/flip",
    });
    const flipsGoneAtRetire: string[][] = [];
    h.undistortSeam.detach = (_id: string) =>
      void flipsGoneAtRetire.push([...h.flipSeam.detached]);
    await h.setState("rectify", false);
    await settle();
    expect(flipsGoneAtRetire[0]).toEqual([
      "camera/SL/convert/flip",
      "camera/SR/convert/flip",
    ]);
    expect(h.flipSeam.attached.slice(2).map((a) => a.src)).toEqual([
      "camera/SL/convert",
      "camera/SR/convert",
    ]);
    expect(h.state.flipPipes).toEqual({
      L: "camera/SL/convert/flip",
      R: "camera/SR/convert/flip",
    });
    expect(h.tele.scan).not.toBeNull(); // the scan keeps running
  });

  it("teardown retires the rectify pipes after the reader, before the center undistort", async () => {
    const h = await harness({ state: { ring_reader: true } });
    h.session.unsubscribe(h.server);
    await settle(30);
    expect(h.undistortSeam.detached).toEqual([
      RECT.L,
      RECT.R,
      "camera/SC/undistort",
    ]);
    expect(h.session.state.rectifyPipes).toEqual({ L: null, R: null });
  });
});

describe("gain profiles, persistence and drag release", () => {
  it("uses independent preview and per-pattern gains across start, mode change, stop, and exit", async () => {
    const h = await harness();
    await h.setState("preview_gain", 5);
    await h.setState("scan_gains", { ellipse: 11, triangle: 17, sawtooth: 8 });
    await vi.advanceTimersByTimeAsync(200);
    const cam = h.triple.leases.L.camera;
    expect(cam.gain).toBe(5);
    expect(h.session.state.gain).toBe(5);
    await h.call("startScan");
    expect(cam.gain).toBe(11);
    await h.setState("preview_gain", 7);
    expect(cam.gain).toBe(11);
    await h.setState("scan_mode", "triangle");
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(cam.gain).toBe(17);
    await h.call("stopScan");
    expect(cam.gain).toBe(7);
    expect(h.session.state.gain).toBe(7);
    h.session.unsubscribe(h.server);
    await h.session.drained();
    expect(cam.gain).toBe(3);
    expect(ctl.preferences).toMatchObject({
      preview_gain: 7,
      scan_mode: "triangle",
      scan_gains: { ellipse: 11, triangle: 17, sawtooth: 8 },
    });
  });

  it("loads brightness inversion separately and leaves legacy scan reversal as geometry", async () => {
    ctl.preferences = { scan_invert: false, output_invert: true };
    const h = await harness();
    expect(h.session.state.output_invert).toBe(true);
    expect(h.session.state.scan_invert).toBe(false);
  });

  it("remembers independent scan reversal and display inversion without rebuilding the scan", async () => {
    ctl.preferences = { scan_invert: true, output_invert: false };
    const h = await harness();
    expect(h.state.scan_invert).toBe(true);
    expect(h.state.output_invert).toBe(false);
    await h.call("startScan");
    const spec = structuredClone(h.traj().spec);
    const flipPipes = { ...h.state.flipPipes };
    await h.setState("output_invert", true);
    expect(h.state.scan_invert).toBe(true);
    expect(h.traj().spec).toEqual(spec);
    expect(h.state.flipPipes).toEqual(flipPipes);
    expect(ctl.preferences).toMatchObject({ scan_invert: true, output_invert: true });
    await h.setState("scan_invert", false);
    expect(h.session.state.output_invert).toBe(true);
    expect(ctl.preferences).toMatchObject({ scan_invert: false, output_invert: true });
  });

  it("restores the preview gain override and the leases when activation fails after it", async () => {
    ctl.preferences = { preview_gain: 7 };
    const h = await harness({ rawAcquireError: new Error("ring allocation failed") });
    expect(h.triple.leases.L.camera.gain).toBe(7);
    h.session.unsubscribe(h.server);
    await h.session.drained();
    expect(h.triple.leases.L.camera.gain).toBe(3);
    expect(h.triple.leases.R.camera.gain).toBe(3);
    expect(h.triple.leases.L.release).toHaveBeenCalledOnce();
    expect(ctl.positionUpdates).toBe(0);
  });

  it("restores preview gain on a refused scan start and on an unexpected run end", async () => {
    const h = await harness();
    await h.setState("preview_gain", 6);
    await h.setState("scan_gains", { ellipse: 18, triangle: 9, sawtooth: 12 });
    ctl.openError = new Error("cannot open");
    expect(await h.call("startScan")).toBe(false);
    expect(h.triple.leases.L.camera.gain).toBe(6);
    ctl.openError = null;
    await h.call("startScan");
    expect(h.triple.leases.L.camera.gain).toBe(18);
    h.traj().setState("detached");
    await settle(30);
    expect(h.triple.leases.L.camera.gain).toBe(6);
  });

  it("hydrates remembered mode and gains in a new session without restoring scan intent", async () => {
    ctl.preferences = {
      scan_mode: "sawtooth",
      preview_gain: 4,
      scan_gains: { ellipse: 10, triangle: 12, sawtooth: 14 },
    };
    const h = await harness();
    expect(h.session.state.scan_mode).toBe("sawtooth");
    expect(h.session.state.scan_axis_deg).toBe(0);
    expect(h.triple.leases.L.camera.gain).toBe(4);
    expect(h.tele.scan).toBeNull();
    await h.call("startScan");
    expect(h.triple.leases.L.camera.gain).toBe(14);
    const before = chainVolts(
      { x: 0, y: 0 },
      { x: 0, y: (-0.5 * Math.PI) / 180 },
    );
    expect(h.traj().spec.samples[0]!.left.x).toBeCloseTo(before.left.x, 12);
    expect(h.traj().spec.samples[0]!.left.y).toBeCloseTo(before.left.y, 12);
  });

  it("legacy shared gain seeds every independent context and clamps only the applied profile", async () => {
    ctl.preferences = { gain: 30, scan_mode: "triangle" };
    const h = await harness();
    expect(h.session.state.preview_gain).toBe(24);
    expect(h.session.state.scan_gains).toEqual({
      ellipse: 30,
      triangle: 30,
      sawtooth: 30,
    });
    await h.call("startScan");
    expect(h.session.state.scan_gains).toEqual({
      ellipse: 30,
      triangle: 24,
      sawtooth: 30,
    });
    expect(h.triple.leases.L.camera.gain).toBe(24);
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
    h.session.unsubscribe(h.server);
    await h.session.drained();
    expect(await h.call("finishSteer")).toBe(false);
  });

  it("inverts the commanded physical offsets before calibration, retaining each old table's flip direction", async () => {const h=await harness({state:{scan_mode:"triangle",rectify:false}});await h.call("startScan");const old=h.traj(),original=structuredClone(old.spec);await h.setState("scan_invert",true);await vi.advanceTimersByTimeAsync(200);await settle();const current=h.traj();expect(current).not.toBe(old);expect(current.spec.markers).toEqual(original.markers);expect(current.spec.samples[0]!.left).toEqual(original.samples[original.samples.length / 2]!.left);expect(current.spec.samples[current.spec.samples.length / 2]!.right).toEqual(original.samples[0]!.right);old.push({marker:0,status:"OK",tExposure:1n});current.push({marker:0,status:"OK",tExposure:2n});expect(h.flipSeam.pools["camera/SR/convert/flip"]!.map(a=>a.flip)).toEqual([true]);});
});

describe("FoV-derived amplitude", () => {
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
    h.session.unsubscribe(h.server);await h.session.drained();
    ctl.preferences={};
    const unknown=await harness({optical:{focalY:120,L:null,R:null}});
    expect(unknown.tele.scan_amp_max).toBe(2);expect(unknown.tele.scan_amp_default).toBe(.5);
  });
  it("preserves canonical per-eye manual amplitudes over a stale legacy alias when the FoV range expands", async () => {
    ctl.preferences={scan_synced:false,scan_amp:.5,scan_profiles:{L:{scan_amp:1.66},R:{scan_amp:2}}};
    const h=await harness({optical:{focalY:120,L:2,R:3}});
    expect(h.tele.scan_amp_max).toBe(23);expect(h.tele.scan_amp_default).toBe(3);
    expect(h.state.scan_amp).toBe(1.66);expect(h.state.scan_profiles.L.scan_amp).toBe(1.66);expect(h.state.scan_profiles.R.scan_amp).toBe(2);
    expect(h.tele.scan).toBeNull();expect(ctl.trajectories).toHaveLength(0);
  });
  it("keeps automatic defaults automatic across saved profiles and detects an actual right-eye amplitude edit", async () => {
    const h=await harness({optical:{focalY:120,L:2,R:3}});
    await h.setState("scan_synced",false);
    await h.setState("scan_profiles",{...h.state.scan_profiles,R:{...h.state.scan_profiles.R,scan_hz:70}});
    expect(ctl.preferences.scan_amp_manual).toBe(false);
    h.session.unsubscribe(h.server);await h.session.drained();
    const next=await harness({optical:{focalY:240,L:2,R:3}});
    expect(next.state.scan_profiles.L.scan_amp).toBe(1.5);expect(next.state.scan_profiles.R.scan_amp).toBe(1.5);
    await next.setState("scan_profiles",{...next.state.scan_profiles,R:{...next.state.scan_profiles.R,scan_amp:4}});
    expect(ctl.preferences.scan_amp_manual).toBe(true);
    next.session.unsubscribe(next.server);await next.session.drained();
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
    expect(ctl.preferences.scan_amp).toBeUndefined();
    await h.setState("scan_amp", 0.7);
    await h.call("steer", { x: -10, y: 10 });
    expect(h.session.state.scan_amp).toBe(0.7);
    expect(ctl.preferences.scan_amp).toBe(0.7);
  });

  it("accepts amplitudes above the default and clamps edits to the rounded FoV limit", async () => {
    ctl.intrinsicFov = { SL: (13.2 * Math.PI) / 180, SR: (11 * Math.PI) / 180 };
    const h = await harness();
    expect(h.tele.scan_amp_max).toBe(27);
    await h.setState("scan_amp", 25);
    expect(h.session.state.scan_amp).toBe(25);
    await h.setState("scan_amp", 30);
    expect(h.session.state.scan_amp).toBe(27);
    expect(ctl.preferences.scan_amp).toBe(27);
  });

  it("recomputes an automatic default on another activation without converting it into a manual override", async () => {
    ctl.intrinsicFov = { SL: (11 * Math.PI) / 180, SR: (13 * Math.PI) / 180 };
    const h = await harness();
    expect(h.session.state.scan_amp).toBe(4.5);
    h.session.unsubscribe(h.server);
    await h.session.drained();
    ctl.intrinsicFov = { SL: (6 * Math.PI) / 180, SR: (8 * Math.PI) / 180 };
    h.session.subscribe(h.server);
    await settle(45);
    expect(h.session.state.scan_amp).toBe(2.5);
    expect(ctl.preferences.scan_amp).toBeUndefined();
    await h.setState("scan_amp", 1.4);
    h.session.unsubscribe(h.server);
    await h.session.drained();
    ctl.intrinsicFov = { SL: (11 * Math.PI) / 180, SR: (13 * Math.PI) / 180 };
    h.session.subscribe(h.server);
    await settle(45);
    expect(h.session.state.scan_amp).toBe(1.4);
    expect(h.tele.scan_amp_default).toBe(4.5);
  });
});

describe("automatic vergence timeout", () => {
  it("stops the actual automatic loop after the default two seconds and holds its final pose", async () => {
    const h = await harness();
    await h.call("steer", { x: 20, y: 15 });
    expect(await h.call("finishSteer")).toBe(true);
    expect(ctl.workers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(h.session.state.auto_vergence).toBe(true);
    const held = { verge: h.session.state.verge, shift: h.session.state.shift };
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.session.state.auto_vergence).toBe(false);
    expect(h.tele.vergence_status).toBe("off");
    expect(h.tele.vergence_blocked).toBeNull();
    expect(ctl.workers).toHaveLength(0);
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
    expect(ctl.workers).toHaveLength(0);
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
    expect(ctl.workers).toHaveLength(2);
    await h.call("stopVergence");
    expect(ctl.workers).toHaveLength(0);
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
    expect(ctl.workers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.session.state.auto_vergence).toBe(true);
    await h.call("stopVergence");
  });

  it("explicit early stop and teardown cancel old timers; scan start ends only automatic ownership", async () => {
    const h = await harness();
    await h.call("finishSteer");
    await vi.advanceTimersByTimeAsync(500);
    await h.call("stopVergence");
    expect(ctl.workers).toHaveLength(0);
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
    expect(ctl.workers).toHaveLength(0);
    await h.call("stopScan");
    await h.call("finishSteer");
    h.session.unsubscribe(h.server);
    await h.session.drained();
    expect(ctl.workers).toHaveLength(0);
    h.session.subscribe(h.server);
    await settle(45);
    await h.call("startVergence");
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.session.state.auto_vergence).toBe(true);
    await h.call("stopVergence");
  });
});


describe("independent scan profiles", () => {
  it("probes both foveas at minimum exposure, restores preview timing and caps loaded profiles", async () => {
    ctl.preferences = { scan_hz: 160 };
    const h = await harness({
      modes: ["Timed"],
      configureCameras({ L, C, R }) {
        C.frame_rate_range = { min: 1, max: 10 };
        for (const [cam, max] of [[L, 125], [R, 80]] as const) {
          cam.exposure = 200_000;
          Object.defineProperty(cam, "frame_rate_range", {
            get: () => ({ min: 1, max: Math.min(max, 1e6 / cam.exposure) }),
          });
        }
      },
    });

    expect(h.tele.scan_max_hz).toEqual({ L: 125, R: 80 });
    for (const side of ["L", "R"] as const) {
      expect(h.session.state.scan_profiles[side].scan_hz).toBe(80);
      expect(h.triple.leases[side].camera).toMatchObject({
        exposure: 200_000, exposure_auto: "Continuous", frame_rate_enable: true, frame_rate: 30,
      });
    }
    expect(h.session.state.scan_hz).toBe(80);
    expect(ctl.preferences.scan_hz).toBe(160);
    expect((ctl.preferences.scan_profiles as typeof h.session.state.scan_profiles).L.scan_hz).toBe(160);

    expect(await h.call("startScan")).toBe(true);
    expect(ctl.trajectories.map(t => t.spec.periodUs)).toEqual([12_500, 12_500]);
    await h.call("stopScan");
    h.session.unsubscribe(h.server);
    await h.session.drained();
    h.session.subscribe(h.server);
    await settle(45);
    expect(h.session.state.scan_hz).toBe(80);
    expect(ctl.preferences.scan_hz).toBe(160);

    const profiles = structuredClone(h.session.state.scan_profiles);
    await h.setState("scan_profiles", { L: { ...profiles.L, scan_hz: 40 }, R: profiles.R });
    expect(h.session.state.scan_hz).toBe(40);
    expect(ctl.preferences.scan_hz).toBe(40);
    expect((ctl.preferences.scan_profiles as typeof h.session.state.scan_profiles).L.scan_hz).toBe(40);
  });

  it("falls back to readable bounds if the camera refuses the exposure probe", async () => {
    const h = await harness({
      state: { scan_hz: 90 },
      configureCameras({ R }) {
        R.frame_rate_range = { min: 1, max: 50 };
        Object.defineProperty(R, "exposure", {
          get: () => 12_000,
          set: (exposure: number) => {
            if (exposure !== 12_000) throw new Error("exposure locked");
          },
        });
      },
    });
    expect(h.tele.scan_max_hz).toEqual({ L: 60, R: 50 });
    expect(h.triple.leases.R.camera.exposure_auto).toBe("Continuous");
    expect(h.triple.leases.R.camera.exposure).toBe(12_000);
    expect(h.session.state.scan_hz).toBe(50);
  });

  it("caps shared writes, independent profile edits and relinking from the faster eye", async () => {
    const h = await harness({
      configureCameras({ L, R }) {
        L.frame_rate_range = { min: 1, max: 125 };
        R.frame_rate_range = { min: 1, max: 80 };
      },
    });
    await h.setState("scan_hz", 150);
    expect(h.session.state.scan_hz).toBe(80);
    expect(h.session.state.scan_profiles.R.scan_hz).toBe(80);
    await h.call("setScanLinked", { linked: false, source: "L" });
    const profiles = structuredClone(h.session.state.scan_profiles);
    await h.setState("scan_profiles", {
      L: { ...profiles.L, scan_hz: 150 },
      R: { ...profiles.R, scan_hz: 150 },
    });
    expect(h.session.state.scan_profiles.L.scan_hz).toBe(125);
    expect(h.session.state.scan_profiles.R.scan_hz).toBe(80);
    const shape = {
      version: 1, frame: "wide-angular-offset", units: "rad", periodUs: 5000,
      dc: { x: 0, y: 0 }, harmonics: [],
    };
    await h.call("setFourierScan", { shape, side: "L" });
    expect(h.session.state.scan_profiles.L.scan_fourier?.periodUs).toBe(8000);
    expect(h.session.state.scan_profiles.R.scan_fourier).toBeNull();
    await h.call("setScanLinked", { linked: true, source: "L" });
    for (const side of ["L", "R"] as const)
      expect(h.session.state.scan_profiles[side].scan_fourier?.periodUs).toBe(12_500);
    expect(h.session.state.scan_fourier?.periodUs).toBe(12_500);
    expect(await h.call("startScan")).toBe(true);
    expect(ctl.trajectories.map(t => t.spec.periodUs)).toEqual([12_500, 12_500]);
  });

  it("refuses to start when the reported maximum is below the preset minimum", async () => {
    const h = await harness({ maxFps: 0.5 });
    expect(await h.call("startScan")).toBe(false);
    expect(h.tele.scan_blocked).toContain("below the minimum scan frequency");
    expect(ctl.triggerOn).toEqual([]);
  });

  it("defaults to synchronized 50.00 Hz and remembers frequency to hundredths", async () => {
    expect(mirrorLink.state.scan_hz).toBe(50);
    expect(mirrorLink.state.scan_synced).toBe(true);
    ctl.preferences = {scan_hz:37.1234567};
    const h=await harness();
    expect(h.session.state.scan_hz).toBe(37.12);
    await h.setState("scan_hz",42.9876543);
    expect(h.session.state.scan_hz).toBe(42.99);
    expect(ctl.preferences.scan_hz).toBe(42.99);
  });
  it("splits by copying the current shared profile, persists independent settings and rejoins from Left", async () => {
    const h=await harness({maxFps:80,state:{scan_mode:"triangle",scan_hz:22.2,scan_phase:1.2,scan_amp:0.7}});
    await h.setState("scan_synced",false);
    const profiles=structuredClone(h.session.state.scan_profiles);
    expect(profiles.L.scan_hz).toBe(22.2);
    expect(profiles.R).toEqual(profiles.L);
    profiles.L.scan_hz=31.2345;profiles.L.scan_phase=2.1;
    profiles.R.scan_mode="sawtooth";profiles.R.scan_hz=67.8;
    await h.setState("scan_profiles",profiles);
    expect(h.session.state.scan_profiles.L.scan_hz).toBe(31.23);
    expect(h.session.state.scan_profiles.R.scan_mode).toBe("sawtooth");
    expect((ctl.preferences.scan_profiles as any).R.scan_hz).toBe(67.8);
    await h.setState("scan_synced",true);
    expect(h.session.state.scan_hz).toBe(31.23);
    expect(h.session.state.scan_phase).toBe(2.1);
    expect(h.session.state.scan_mode).toBe("triangle");
  });
  it("sets independent scan directions through complete profile state", async () => {
    const h = await harness();
    await h.setState("scan_synced", false);
    const profiles = structuredClone(h.session.state.scan_profiles);
    profiles.L.scan_axis_deg = 450;
    profiles.R.scan_axis_deg = -450;
    await h.setState("scan_profiles", profiles);
    expect(h.session.state.scan_profiles.L.scan_axis_deg).toBe(90);
    expect(h.session.state.scan_profiles.R.scan_axis_deg).toBe(-90);
    expect(await h.call("startScan")).toBe(true);
    const [left, right] = ctl.trajectories;
    const amp = profiles.L.scan_amp * Math.PI / 180;
    const wantL = chainVolts({ x: 0, y: 0 }, { x: 0, y: amp });
    const wantR = chainVolts({ x: 0, y: 0 }, { x: 0, y: -amp });
    expect(left!.spec.samples[0]!.left.y).toBeCloseTo(wantL.left.y, 9);
    expect(right!.spec.samples[0]!.right.y).toBeCloseTo(wantR.right.y, 9);
  });
  it("runs different periods and phases with eye-specific windows and flip anchors", async () => {
    const h=await harness({maxFps:500});
    await h.setState("scan_synced",false);
    const profiles=structuredClone(h.session.state.scan_profiles);
    profiles.L.scan_mode="triangle";profiles.L.scan_hz=10;profiles.L.scan_phase=Math.PI;
    profiles.L.scan_exposure_delay_us=100000;
    profiles.R.scan_mode="ellipse";profiles.R.scan_hz=25;profiles.R.scan_phase=0;
    await h.setState("scan_profiles",profiles);
    expect(await h.call("startScan")).toBe(true);
    const [left,right]=ctl.trajectories;
    expect(left!.spec.periodUs).toBe(200000);
    expect(right!.spec.periodUs).toBe(40000);
    expect(left!.spec.markers!.every(m=>JSON.stringify(m.cameras)==='["L"]')).toBe(true);
    expect(right!.spec.markers!.every(m=>JSON.stringify(m.cameras)==='["R"]')).toBe(true);
    expect(left!.startedAt!-right!.startedAt!).toBe(100000000n);
    expect(h.flipSeam.attached).toHaveLength(1);
    left!.push({marker:0,status:"OK",tExposure:2000000000n});
    right!.push({marker:0,status:"OK",tExposure:2000000000n});
    await settle();
    const anchors=Object.values(h.flipSeam.pools).flat();
    expect(anchors).toHaveLength(1);
    expect(anchors[0]!.flip).toBe(false); // Delayed into the other half, still rising.
    expect(h.tele.scan_eyes.L.hz).toBe(10);
    expect(h.tele.scan_eyes.R.hz).toBe(25);
    await h.call("stopScan");
    expect(left!.closes).toBeGreaterThan(0);
    expect(right!.closes).toBeGreaterThan(0);
    expect(ctl.triggerOff).toEqual(["SL","SR"]);
  });
  it("edits only the changed eye's clock and restores both cameras on failure", async () => {
    const h=await harness({maxFps:500});
    await h.setState("scan_synced",false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await h.call("startScan")).toBe(true);
    const originalRight=ctl.trajectories[1]!;
    const profiles=structuredClone(h.session.state.scan_profiles);
    profiles.L.scan_hz=23;
    await h.setState("scan_profiles",profiles);
    await vi.advanceTimersByTimeAsync(200);
    await settle(40);
    expect(originalRight.closes).toBe(0);
    expect(originalRight.startCalls).toBe(1);
    expect(ctl.trajectories.at(-1)!.spec.periodUs).toBe(Math.round(1000000/23));
    ctl.openError=new Error("table unavailable");
    profiles.L.scan_hz=27;
    await h.setState("scan_profiles",profiles);
    await vi.advanceTimersByTimeAsync(200);
    await settle(40);
    expect(h.tele.scan).toBeNull();
    expect(h.tele.scan_blocked_kind).toBe("stopped");
    expect(ctl.triggerOff).toEqual(["SL","SR"]);
  });
  it("uses each eye's Timed fallback and readout limits independently", async () => {
    const h=await harness({maxFps:500});
    h.triple.leases.L.camera.modes.splice(0,2,"Timed");
    h.triple.leases.L.camera.features.SensorReadoutTime="100000";
    h.triple.leases.R.camera.features.SensorReadoutTime="1000";
    await h.setState("scan_synced",false);
    const profiles=structuredClone(h.session.state.scan_profiles);
    profiles.L.scan_hz=20;profiles.L.scan_window=[0.1,0.5];
    profiles.R.scan_hz=40;profiles.R.scan_window=[0.1,0.9];
    await h.setState("scan_profiles",profiles);
    expect(await h.call("startScan")).toBe(true);
    expect(h.tele.scan_eyes.L.exposure_mode).toBe("Timed");
    expect(h.tele.scan_eyes.R.exposure_mode).toBe("TriggerWidth");
    expect(h.tele.scan_eyes.L.exposure_us.L).toBe(20000);
    expect(h.tele.scan_eyes.L.mismatch_reason).toContain("sensor readout");
    expect(h.tele.scan_eyes.R.mismatch).toBe(false);
    expect(ctl.trajectories[0]!.spec.markers![0]!.pulseUs).toBe(20000);
    expect(ctl.trajectories[1]!.spec.markers![0]!.pulseUs).toBe(20000);
  });
  it("refuses split scans on older firmware before touching cameras", async () => {
    const h=await harness();
    ctl.controller!.v23Capable=false;
    await h.setState("scan_synced",false);
    expect(await h.call("startScan")).toBe(false);
    expect(ctl.triggerOn).toEqual([]);
    expect(h.tele.scan_blocked).toContain("2.3.0");
  });
});


describe("independent per-eye chip decoders",()=>{
  const decoders=()=>ctl.workers.filter(w=>w.init.meterName?.includes("/chip-decoder/"));
  it("restores the linear decoder per eye and rejects old results after changing algorithms", async () => {
    ctl.preferences = { scan_mode: "triangle", linear_algorithms: { L: "original", R: "invalid" } };
    const h = await harness({ state: { decoder_eyes: {
      L: { enabled: true, view: "off" }, R: { enabled: true, view: "off" },
    } } });
    await h.call("startScan");
    const left = decoders().find(w => w.init.pipes[0].role === "L")!;
    const right = decoders().find(w => w.init.pipes[0].role === "R")!;
    expect(left.params!.roles.L.algorithm).toBe("original");
    expect(right.params!.roles.R.algorithm).toBe("adaptive");
    const peer = right.params!.roles.R.profileRevision;
    const source = { role: "L", seq: 1, width: 80, height: 60, scanMode: "triangle",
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
    expect(ctl.preferences.linear_algorithms).toEqual({ L: "adaptive", R: "adaptive" });
    expect(ctl.preferences).not.toHaveProperty("decoder_eyes");
    h.session.unsubscribe(h.server);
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
    h.session.unsubscribe(h.server);
    await h.session.drained();
  });
  it("owns singleton role/pipe graph rows and disabling/re-enabling one eye preserves its peer worker and revision",async()=>{
    const h=await harness({state:{decoder_eyes:{L:{enabled:true,view:"off"},R:{enabled:true,view:"off"}}}});
    expect(decoders().map(w=>w.init.meterName)).toEqual(["win/mirror-link/chip-decoder/L","win/mirror-link/chip-decoder/R"]);
    expect(decoders().map(w=>w.init.pipes.map(p=>p.role))).toEqual([["L"],["R"]]);
    expect(ctl.wirings.flatMap(w=>w.nodes).filter(n=>n.kind==="chip-decoder")).toHaveLength(2);
    await h.call("startScan");
    const peer=decoders().find(w=>w.init.pipes[0].role==="R")!;
    const revision=peer.params!.roles.R.profileRevision;
    await h.setState("decoder_eyes",{L:{enabled:false,view:"off"},R:{enabled:true,view:"off"}});
    expect(decoders()).toEqual([peer]);
    expect(peer.params!.roles.R.profileRevision).toBe(revision);
    await h.setState("decoder_eyes",{L:{enabled:true,view:"off"},R:{enabled:true,view:"off"}});
    expect(decoders()).toHaveLength(2);
    expect(decoders().find(w=>w.init.pipes[0].role==="R")).toBe(peer);
    h.session.unsubscribe(h.server);await h.session.drained();
    expect(decoders()).toHaveLength(0);
    expect(ctl.wirings.flatMap(w=>w.nodes).filter(n=>n.kind==="chip-decoder")).toHaveLength(0);
  });
  it("rolls back the first eye and both pipe references when the second eye fails during activation",async()=>{
    const h=await harness({decoderSpawnFailure:"R",state:{rectify:false,decoder_eyes:{L:{enabled:true,view:"off"},R:{enabled:true,view:"off"}}}});
    await settle(40);
    expect(decoders()).toHaveLength(0);
    expect(ctl.wirings.flatMap(w=>w.nodes).filter(n=>n.kind==="chip-decoder")).toHaveLength(0);
    for(const id of ["camera/SL/convert","camera/SR/convert"]){
      expect(h.broker.connect.mock.calls.filter(c=>c[0]===id)).toHaveLength(1);
      expect(h.broker.disconnect.mock.calls.filter(c=>c[0]===id)).toHaveLength(1);
    }
    h.session.unsubscribe(h.server);await h.session.drained();
    expect(decoders()).toHaveLength(0);
  });
  it("routes results only from their owning worker and retires just the changed eye's triangle consumer",async()=>{
    const h=await harness({state:{rectify:false,decoder_eyes:{L:{enabled:true,view:"off"},R:{enabled:true,view:"off"}}}});
    await h.call("startScan");
    const left=decoders().find(w=>w.init.pipes[0].role==="L")!,right=decoders().find(w=>w.init.pipes[0].role==="R")!;
    const result=(side:"L"|"R",worker:typeof left)=>({ok:false,circle:null,source:{role:side,seq:8,width:80,height:60,scanMode:"ring",profileRevision:worker.params!.roles[side].profileRevision}});
    left.result!({kind:"result",frames:[],values:{L:result("L",left),R:result("R",right)}});
    await settle();
    expect(h.tele.ring.L?.source.role).toBe("L");expect(h.tele.ring.R).toBeNull();
    right.result!({kind:"result",frames:[],values:{R:result("R",right)}});await settle();
    expect(h.tele.ring.R?.source.role).toBe("R");
    await h.setState("scan_synced",false);
    await vi.advanceTimersByTimeAsync(200);
    await h.setState("scan_profiles",{...h.session.state.scan_profiles,L:{...h.session.state.scan_profiles.L,scan_mode:"triangle"}});
    await vi.advanceTimersByTimeAsync(200);
    await settle(30);
    expect(decoders().find(w=>w.init.pipes[0].role==="R")).toBe(right);
    expect(decoders().find(w=>w.init.pipes[0].role==="L")).not.toBe(left);
    expect(decoders().find(w=>w.init.pipes[0].role==="L")!.init.pipes[0].shmName).toContain("/flip");
  });
});


describe("linked eye controls", () => {
  it("relinks from the most recently edited side with phase, windows, and scope timing intact", async () => {
    const h = await harness();
    await h.call("setScanLinked", { linked: false, source: "L" });
    const edited = structuredClone(h.session.state.scan_profiles);
    Object.assign(edited.R, {
      scan_mode: "triangle",
      scan_phase: 1.7,
      tri_window_sync: false,
      tri_window_rise: [0.12, 0.68],
      tri_window_fall: [0.25, 0.55],
      tri_exposure_delay_us: [50, -75],
    });
    await h.setState("scan_profiles", edited);
    const right = structuredClone(h.session.state.scan_profiles.R);
    expect(h.session.state.scan_profiles.L).not.toEqual(right);
    await h.call("setScanLinked", { linked: true, source: "R" });
    expect(h.session.state.scan_profiles).toEqual({ L: right, R: right });
    expect(h.session.state.scan_phase).toBe(1.7);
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
    expect(ctl.preferences.display_profiles).toEqual({ L: right, R: right });
    expect(ctl.preferences.display_synced).toBe(true);
  });
});

describe("checker capture session", () => {
  async function snapshotPipeFrame(intensity: number, seq: string): Promise<PreviewCaptureFrame> {
    const { port1, port2 } = new MessageChannel();
    const client = createShmClient(() => port1 as unknown as MessagePort);
    port2.once("message", ({ id, buffer }: PipeReadRequest) => {
      new Uint8Array(buffer).set([intensity, 34, 56, 255]);
      // The production preload uses this mapper on the native addon's read.
      port2.postMessage({ kind: PIPE_READ_DONE, id, buffer, ...pipeReadFrameFields({
        seq: BigInt(seq), gen: 1, retries: 0, width: 1, height: 1,
        meta: { deviceTimestamp: 9007199254741097n, systemTimestamp: 18014398509482179n },
      }) }, [buffer]);
    });
    let snapshot: PreviewCaptureFrame | undefined;
    const consumer = createPipeConsumer({
      pipeId: "camera/SL/convert", shmName: "test-frame", ringDepth: 3, epoch: 1,
      spec: {
        id: "camera/SL/convert", dtype: "U8", pixelFormat: "RGBA8", width: 1, height: 1,
        channels: 4, stride: 4, bytesPerFrame: 4, ringDepth: 3,
      },
      headerLayout: { layoutVersion: 4, magic: "FVSHMRG" },
    }, client, frame => {
      if (frame) snapshot = snapshotPreviewFrame(frame);
    });
    try {
      await consumer.poll();
      if (!snapshot) throw new Error("Pipe did not deliver a frame");
      return snapshot;
    } finally {
      consumer.stop();
      client.dispose();
      port2.close();
    }
  }

  it("freezes both displayed frames, updates one side, and saves unchanged pixels after the scan stops", async () => {
    ctl.preferences = { include_blinkcode_telemetry: false };
    const h = await harness({ state: {
      scan_mode: "sawtooth",
      decoder_eyes: { L: { enabled: true, kind: "checker", view: "off" }, R: { enabled: true, kind: "pixels", view: "off" } },
    } });
    const path = await mkdtemp(join(tmpdir(), "decoder-inspection-test-"));
    let position = 0;
    const topic = blinkCodeStripPattern("strip-master-1").topic;
    const readExternal = vi.spyOn(externalTelemetry, "snapshot").mockImplementation(async () => {
      const seq = ++position;
      return [{
        epoch: "test", topic, through: seq, droppedThrough: null,
        entry: { epoch: "test", topic, seq, payload: seq, receivedAt: 1000, source: { transport: "http" } },
      }];
    });
    try {
      expect(await h.call("startScan")).toBe(true);
      const confirmed = ctl.trajectories.find(trajectory => trajectory.spec.leftOnly)!;
      const leftScope = structuredClone(h.tele.scan_scope.L);
      const cell = { row: 1, column: 2, center: { x: 0, y: 0 }, polygon: [] };
      const request = async (kind: "checker" | "pixels", intensity: number, seq: string): Promise<DecoderInspectionRequest> => ({
        kind, cells: [cell], selectedCell: kind === "checker" ? { row: 1, column: 2 } : null, previewInverted: true,
        decoderSource: { seqExact: "100" },
        decoderReadout: { grid: { rows: [{ confidences: [0.875] }] } },
        frame: await snapshotPipeFrame(intensity, seq),
      });
      const first = await h.call<Record<"L" | "R", number>>("inspectDecoder", {
        requests: { L: await request("checker", 19, "101"), R: await request("pixels", 43, "102") },
      });
      expect(h.tele.decoder_inspection).toEqual(first);
      const newLeft = await h.call<{ L: number }>("inspectDecoder", {
        requests: { L: await request("checker", 27, "9007199254740993") },
      });
      expect(h.tele.decoder_inspection).toEqual({ ...first, ...newLeft });
      await h.call("stopScan");
      expect(await h.call("getDecoderInspection", { side: "L", id: first.L })).toBeNull();
      const right = await h.call<DecoderInspection>("getDecoderInspection", { side: "R", id: first.R });
      expect(right).toMatchObject({ kind: "pixels", selectedCell: null, source: { seqExact: "102" } });
      const left = await h.call<DecoderInspection>("getDecoderInspection", { side: "L", id: newLeft.L });
      expect(left).toMatchObject({
        decoderSource: { seqExact: "100" },
        source: {
          seqExact: "9007199254740993", deviceTimestampExact: "9007199254741097", systemTimestampExact: "18014398509482179",
        },
        selectedCell: { row: 1, column: 2 },
        pixels: Uint8Array.of(27, 34, 56, 255),
        scan: {
          state: { scan_mode: "sawtooth" },
          scope: leftScope,
          provenance: { scope: "applied-at-freeze", exact_frame_match: false, trajectory_id: confirmed.id },
        },
      });
      expect(left.scan?.voltage_samples).toEqual(confirmed.spec.samples.map(({ left, tOffsetUs }) => ({
        ...left, t_offset_us: tOffsetUs,
      })));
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
          seqExact: "9007199254740993", deviceTimestampExact: "9007199254741097", systemTimestampExact: "18014398509482179",
        },
        metadata: { app: "mirror-link", displayed_frame: { frame: {
          deviceTimestamp: "9007199254741097", systemTimestamp: "18014398509482179",
        } } },
        decoderReadout: { grid: { rows: [{ confidences: [0.875] }] } },
        externalTelemetry: { mode: "inspection", selection: [{ through: 2, entry: { seq: 2 } }] },
      });
      const pixels = await h.call<string>("saveDecoderInspection", {
        side: "R", id: first.R, path: join(path, "pixels.png"),
      });
      expect((await readFile(pixels))[24]).toBe(8);
      const pixelMeta = JSON.parse(await readFile(join(path, "pixels.json"), "utf8"));
      expect(pixelMeta.externalTelemetry.selection).toMatchObject([{ through: 1, entry: { seq: 1 } }]);
      expect(readExternal.mock.calls).toEqual([[[BLINKCODE_STRIP_TOPICS]], [[BLINKCODE_STRIP_TOPICS]]]);
      expect(h.tele.checker_collecting).toEqual({ L: null, R: null });
    } finally {
      readExternal.mockRestore();
      h.session.unsubscribe(h.server);
      await h.session.drained();
      await rm(path, { recursive: true, force: true });
    }
  });

  it("uses both projected directions for oblique triangle marker flips", async () => {
    const h = await harness({ state: {
      scan_mode: "triangle", scan_axis_deg: 45,
      decoder_eyes: { L: { enabled: true, kind: "checker", view: "off" }, R: { enabled: true, view: "off" } },
    } });
    expect(await h.call("startScan")).toBe(true);
    const left = ctl.workers.find(w => w.init.params?.kind === "mirror-checker")!;
    const right = ctl.workers.find(w => w.init.params?.kind === "ring")!;
    await h.call("setDecoderPsfVisible", { visible: true });
    await h.call("setDecoderPsfFocus", { side: "R", selectedCell: { row: 0, column: 1 } });
    expect(left.params?.psf).toBe(true);
    expect(right.params?.psf).toBeUndefined();
    expect(right.params?.psfFocus).toBeUndefined();
    const selectedCell = { row: 0, column: 2 };
    await h.call("setDecoderPsfFocus", { side: "L", selectedCell, requestId: 1 });
    expect(left.params?.psfFocus.L).toEqual({ selectedCell, requestId: 1 });
    await h.call("setDecoderPsfFocus", { side: "L", selectedCell, requestId: 2 });
    expect(left.params?.psfFocus.L).toEqual({ selectedCell, requestId: 2 });
    await h.call("setDecoderPsfFocus", { side: "L", selectedCell: null });
    expect(left.params?.psfFocus.L).toBeNull();
    await h.call("setDecoderPsfFocus", { side: "L", selectedCell, requestId: 3 });
    await h.call("setDecoderPsfVisible", { visible: false });
    expect(left.params?.psfFocus.L).toBeNull();
    expect(left.params?.psf).toBe(false);
    const { trajectory, trajectoryAlternates } = left.params!.roles.L;
    expect(trajectory.scanAxis.x).toBeCloseTo(Math.SQRT1_2, 3);
    expect(trajectory.scanAxis.y).toBeCloseTo(Math.SQRT1_2, 3);
    expect(trajectoryAlternates[0].scanAxis.x).toBeCloseTo(Math.SQRT1_2, 3);
    expect(trajectoryAlternates[0].scanAxis.y).toBeCloseTo(-Math.SQRT1_2, 3);
    expect(ctl.workers.filter(w => w.init.params?.kind === "ring").map(w => w.init.pipes[0].role)).toEqual(["R"]);
    await h.call("stopScan");
    expect(ctl.workers.find(w => w.init.params?.kind === "mirror-checker")!.params!.enabled).toBe(false);
  });

  it("saves exact checker frames and per-frame telemetry snapshots after stopping the scan", async () => {
    const h = await harness({ modes: ["Timed"], state: {
      scan_mode: "sawtooth",
      decoder_eyes: { L: { enabled: true, kind: "checker", view: "off" }, R: { enabled: false, view: "off" } },
    } });
    const destination = await mkdtemp(join(tmpdir(), "mirror-checker-session-test-"));
    const readExternal = vi.spyOn(externalTelemetry, "snapshot")
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("Snapshot unavailable"));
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
      expect(readExternal.mock.calls).toEqual([[[BLINKCODE_STRIP_TOPICS]], [[BLINKCODE_STRIP_TOPICS]]]);
      expect(metadata.externalTelemetry).toMatchObject({
        mode: "checker", requestedAt: expect.any(Number), requestedAtSteadyNs: expect.any(String),
        selection: [], topics: [BLINKCODE_STRIP_TOPICS],
      });
      expect(secondMetadata.externalTelemetry).toMatchObject({
        mode: "checker", topics: [BLINKCODE_STRIP_TOPICS], error: "Snapshot unavailable",
      });
      const collection = JSON.parse(await readFile(join(dir, "collection.json"), "utf8"));
      expect(collection.context.image.source).toBe("checker-decoder-input");
      expect(collection.context.image.exposure).toMatchObject({
        mode: "Timed", timed_duration_us: timedExposure, trigger_widths_us: null,
      });
      const { angle_rad, voltage_v } = collection.context.trajectory.nominal_pose;
      expect(angle_rad).toEqual(conv.V2A.L(voltage_v));
      expect(collection.context.calibration.nominal_raw_to_rectified).toEqual(Array.from(conv.A2H.L(angle_rad)));
      expect(collection.context.trajectory.exact_trigger_join).toBe(false);
      await h.call("setCheckerCapture", { side: "L", armed: false });
      expect(ctl.preferences.checker_capture).toEqual({ L: { armed: false, count: 2 }, R: { armed: true, count: 16 } });
      await h.session.closeCheckerCollections();
      await settle();
    } finally {
      readExternal.mockRestore();
      await h.session.closeCheckerCollections();
      await rm(destination, { recursive: true, force: true });
    }
  });
});

describe("asymmetric triangle triggers", () => {
  it.each(["rise", "fall"] as const)("arms the %s-only pulse and reports one trigger per full period", async sweep => {
    const h = await harness({ maxFps: 10, modes: ["Timed"], state: {
      scan_mode: "triangle", tri_rise_share: 0.25, tri_window_sync: false,
      tri_trigger_rise: sweep === "rise", tri_trigger_fall: sweep === "fall",
      tri_window_rise: [0.1, 0.5], tri_window_fall: [0.2, 0.6],
    } });
    expect(await h.call("startScan")).toBe(true);
    const pulse = sweep === "rise" ? 20000 : 60000;
    expect(h.traj().spec.periodUs).toBe(200000);
    expect(h.traj().spec.markers).toHaveLength(1);
    expect(h.tele.scan.exposure_us).toEqual({ L: pulse, R: pulse });
    expect(h.tele.scan.windows[0].sweep).toBe(sweep);
    expect(h.tele.scan.mismatch).toBe(false);
    expect(h.tele.scan_scope.R.markers[0].sweep).toBe(sweep);
  });
  it("normalizes live attempts to disable every exposure visibly", async () => {
    const h = await harness({ state: { scan_mode: "triangle", tri_trigger_rise: false } });
    await h.setState("tri_trigger_fall", false);
    expect(h.session.state.tri_trigger_fall).toBe(true);
    expect(ctl.reports.some(r => String(r.message ?? r).includes("At least one triangle"))).toBe(true);
    const invalid = { ...h.session.state.scan_profiles.L, tri_trigger_rise: false, tri_trigger_fall: false };
    await h.setState("scan_profiles", { L: invalid, R: invalid });
    expect(h.session.state.scan_profiles.L.tri_trigger_rise || h.session.state.scan_profiles.L.tri_trigger_fall).toBe(true);
  });
  it("refuses exact zero-time reset on older firmware before arming cameras", async () => {
    const h = await harness({ state: { scan_mode: "triangle", tri_rise_share: 0 } });
    expect(await h.call("startScan")).toBe(false);
    expect(h.tele.scan_blocked).toContain("firmware 2.5");
    expect(ctl.triggerOn).toEqual([]);
    ctl.controller!.terminalTrajectoryCapable = true;
    expect(await h.call("startScan")).toBe(true);
    expect(h.traj().spec.samples.at(-1)!.tOffsetUs).toBe(200000);
    expect(h.tele.scan.windows).toHaveLength(1);
    expect(h.tele.scan.windows[0].sweep).toBe("fall");
  });
});
