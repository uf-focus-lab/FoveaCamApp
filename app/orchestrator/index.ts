// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Orchestrator process entry. Runs in an Electron `utilityProcess` (event loop not
// bound to any UI render loop), so `core` runs here with full async throughput; main
// hands us one `MessagePortMain` per renderer connection. This file is the session
// registration list plus the two cross-cutting sessions (`system`, `controller`).

import { Shm, Pipe, Aravis, Topology, steadyNowNs, cleanup, installCrashHandler } from "core";
import { onClockMetrics } from "core/Aravis";
import { setHostClock } from "./time-align.js";
import { wireClockMetrics } from "./clock-calibration.js";
import {
  createShmFrameTransport,
  type ShmApi,
} from "./frame-transport.js";
import { Hub, setFrameTransportFactory, type ServerSession } from "./runtime.js";
import { AgentRuntime } from "./agent-runtime.js";
import { respondAgentRequest } from "./agent-transport.js";
import type { AgentOperation } from "../lib/agent/types.js";
import {
  armHardwareGate,
  hardwareCleared,
  signalHardwareClear,
  onHardwareWaitChange,
} from "./hardware-gate.js";
import { closeRegistry, releaseAll, setRegistryPipeSeam } from "./registry.js";
import { pipeSession, asBroker, createFoveaMaterializer } from "./pipe-session.js";
import { createRawPipeRegistry } from "./raw-pipe.js";
import type { UndistortPipeSeam } from "./undistort-pipe.js";
import { buildTopology } from "./graph-topology.js";
import { registerNativeProbe, registerNodeReports, nodeReports } from "./native-probes.js";
import type { WorkloadSnapshot } from "@lib/orchestrator/stats.js";
import { onReport, onSpan, span } from "./diagnostics.js";
import { systemSession } from "./sessions/system.js";
import { controllerSession, quiesceController } from "./sessions/controller.js";
import { controllerNode } from "./controller-node.js";
import liveViewSession from "@modules/single-capture/session";
import manageCamerasSession from "@modules/manage-cameras/session";
import manualControlSession from "@modules/manual-control/session";
import mirrorLinkSession from "@modules/mirror-link/session";
import multiFoveaSession from "@modules/multi-fovea/session";
import disparityScopeSession from "@modules/disparity-scope/session";
import splitTrackingSession from "@modules/split-tracking/session";
import calibrateIntrinsicSession from "@modules/calibrate-intrinsic/session";
import calibrateDynamicsSession from "@modules/calibrate-dynamics/session";
import calibrateDriftSession from "@modules/calibrate-drift/session";
import calibrateDistortionSession from "@modules/calibrate-distortion/session";
import calibrateExtrinsicSession from "@modules/calibrate-extrinsic/session";

// Boot phase timing. `FOVEA_FORK_TS`
// is stamped by `main.ts` right before `utilityProcess.fork()`; by the time
// this line runs, every statically-imported module (including `core`'s
// native addon, imported transitively above) has already been resolved —
// ESM evaluates the whole static import graph bottom-up before this file's
// body runs — so this one span covers fork + native-addon load + module
// eval as a single leg (there's no way to isolate "core import" alone
// without switching the whole graph to dynamic imports, not worth the risk
// for a measurement feature).
// Trace any native crash to stderr with a symbolicatable backtrace before the
// process dies, WITHOUT changing exit-code semantics (exit 6 still triggers
// the janitor). Earliest core-loading point — `core` is already resolved by
// the static import above.
installCrashHandler();

const forkTs = Number(process.env.FOVEA_FORK_TS);
if (Number.isFinite(forkTs)) span("boot.forkToLoad", Date.now() - forkTs);

// Disposable-orchestrator gate: close the hardware-acquisition gate
// at boot so no session opens a camera / the MEMS serial until main sends
// `hardware-clear` (the previous hardware instance confirmed dead + swept).
// Armed BEFORE any port attaches (subscriptions — hence activation — can only
// arrive after the first `channel:connect` message below).
armHardwareGate();

const hub = new Hub();
setFrameTransportFactory(() => createShmFrameTransport(Shm as ShmApi));

// Unified time: the NATIVE steady clock is the single time
// authority — every JS hostNowNs reading (mirror history, calibration
// registry ages, homography feeder stamps) joins the owner-applied frame
// domain. Then arm the clock-metrics push channel: the camera owner threads
// calibrate autonomously (init + 30s drift) and their rows land in the JS
// registry through this one gated callback.
setHostClock(steadyNowNs);
wireClockMetrics(onClockMetrics);

// Forward process-wide diagnostics (registry sink-throw isolation, etc.) to
// every connected renderer, so failures are visible without watching the
// orchestrator console.
onReport((scope, message, level) => hub.reportError(scope, message, level));
// Same pattern for structured timing spans — live broadcast so a
// future profiler window can render a timeline without polling.
onSpan((s) => hub.reportSpan(s));

// --- pipe broker: advertises `camera:<serial>` SHM pipes ------------------
// The pipe session + broker; the registry (un)advertises a pipe per shared
// camera and attaches the native `CaptureSink` (the SHM preview write is
// native, off the JS loop).
// The fovea crop brick (fused map-ROI FoveaStream). The materializer advertises
// the max-footprint pipe, loads the PLAIN persisted calibration
// (undistorted-coordinate crops when calibrated), and attaches the native
// producer; teardown detaches + drops. Camera source = the LEASED handle only
// (a fovea is composable only while its camera lives — unleased compose fails
// loudly, never acquires). `pipeBroker` is referenced lazily (materialize runs
// long after module init — no TDZ).
const aravisFovea: Pick<
  typeof Aravis,
  "attachFoveaPipe" | "setFoveaRect" | "detachFoveaPipe"
> = Aravis;
// Unified-topology: fovea slots CHAIN on the camera's shared undistort
// brick (else the shared converter — uncalibrated degrade). No per-fovea cal
// loading: undistortion happens ONCE upstream.
const foveaMaterializer = createFoveaMaterializer({
  pipes: () => pipeBroker, // lazy — materialize runs long after init
  brick: {
    attach: (src, id, opts) => aravisFovea.attachFoveaPipe(src, id, opts),
    detach: (id) => aravisFovea.detachFoveaPipe(id),
  },
});

const pipeBroker = pipeSession({
  broker: asBroker(Pipe),
  // Compose protocol: authoritative caller identity + destroy signal from
  // window tagging.
  windowIdOf: (ch) => hub.windowIdOf(ch),
  onWindowClosed: (fn) => hub.onWindowClosed(fn),
  // Reconcile leaked raw connect refcounts when a renderer port closes.
  onChannelClosed: (fn) => hub.onChannelClosed(fn),
  materializers: { fovea: foveaMaterializer },
});
hub.add(pipeBroker.session);
setRegistryPipeSeam({
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (camera, pipeId) => void Aravis.attachCameraPipe(camera, pipeId),
  detach: (pipeId) => void Aravis.detachCameraPipe(pipeId),
});
const undistortSeam: UndistortPipeSeam = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (sourcePipeId, pipeId, options) =>
    void Aravis.attachUndistortPipe(sourcePipeId, pipeId, options),
  detach: (pipeId) => void Aravis.detachUndistortPipe(pipeId),
};
// Fold every live SHM pipe producer's native meter into
// `perfSnapshot.workloads` (probed out-of-loop; `ProbeSnapshot` === the JS
// `WorkloadSnapshot` shape). The KCF tracker registers its own probe from
// the tracking session.
registerNativeProbe(
  () => Pipe.probeAll() as unknown as Record<string, WorkloadSnapshot>,
);
// The per-camera BGRA converter threads — a sibling probe, one
// `converter:<target>` row per active converter (absent when parked/detached).
registerNativeProbe(
  () => Aravis.converterProbeAll() as unknown as Record<string, WorkloadSnapshot>,
);
// The per-camera undistort threads — same sibling-probe shape,
// one `undistort:<format>` row per active undistort pipe (absent when parked).
registerNativeProbe(
  () => Aravis.undistortProbeAll() as unknown as Record<string, WorkloadSnapshot>,
);
// Unified-topology REAL-REPORT layer: every live native brick self-reports
// its NodeReport (convert ← camera, undistort ← convert, fovea ← undistort —
// ACTUAL chain inputs). These rows REPLACE the fold's adapter synthesis by id,
// so the graph shows real wiring wherever a brick reports.
registerNodeReports(
  () => Topology.report() as unknown as import("@lib/orchestrator/graph-contract.js").NodeReport[],
);

// --- live camera view: frame-path validation slice -----------------------
const liveview = hub.add(liveViewSession());

// --- manage-cameras: per-camera config + preview -------------------------
const manageCameras = hub.add(manageCamerasSession());

// --- controller: serial MEMS mirror device (dormant until `connect`) ------
// Create the long-lived controller NODE up front: registers its `controller`
// graph node BEFORE any session's PID/position edges, so the declared node
// (with the serial-meter statsKey) wins over a synthesized placeholder. The
// session binds/unbinds the device.
controllerNode();
hub.add(controllerSession());

// The full-bit-depth `camera/<serial>/raw` pipes the recorder node
// FIFO-consumes (Aravis.attachRawPipe publishes `frame->raw` verbatim;
// consumer-gated like every pipe). Seam types the camera as `unknown` so the
// session/recorder unit-test without native core.
// Real d.ts types (both attach fns already type `camera` as `unknown` there,
// so the seam's opaque camera survives) — a `typeof Aravis` Pick, not a
// hand-mirrored shadow interface.
const aravisRaw: Pick<
  typeof Aravis,
  "attachRawPipe" | "detachRawPipe" | "attachRaw12pPipe" | "detachRaw12pPipe"
> = Aravis;
// Kind-routed seam: `"raw"` → the UNPACKED 16-bit container; `"raw12p"` → the
// VERBATIM packed wire payload.
const rawSeam: import("./raw-pipe.js").RawPipeSeam = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (kind, camera, pipeId) =>
    void (kind === "raw12p"
      ? aravisRaw.attachRaw12pPipe(camera, pipeId)
      : aravisRaw.attachRawPipe(camera, pipeId)),
  detach: (kind, pipeId) =>
    void (kind === "raw12p"
      ? aravisRaw.detachRaw12pPipe(pipeId)
      : aravisRaw.detachRawPipe(pipeId)),
};
// ONE process-wide refcounted registry: shared by manual-control + multi-fovea
// so a live raw pipe id is advertised ONCE and shared, never clobbered by a
// second advertise.
const rawPipes = createRawPipeRegistry(rawSeam);

// --- manual-control: manual steering + capture + recording ----------------
// Constructed AFTER the stereo/heatmap/composite seams (below) so it can build
// its center-tile native views (disparity/anaglyph/sgbm; spec §views) — see its
// `hub.add` after the stereo seams are defined.

const aravisCompress = Aravis as unknown as {
  attachCompressPipe(
    sourcePipeId: string,
    pipeId: string,
    options?: { level?: number },
  ): boolean;
  detachCompressPipe(pipeId: string): boolean;
  compressProbeAll(): Record<string, unknown>;
};
const compressSeam: import("./compress-pipe.js").CompressPipeSeam = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (src, id, opts) => void aravisCompress.attachCompressPipe(src, id, opts),
  detach: (id) => void aravisCompress.detachCompressPipe(id),
};
// Compression brick meters — same sibling-probe shape as the other bricks.
registerNativeProbe(
  () => aravisCompress.compressProbeAll() as unknown as Record<string, WorkloadSnapshot>,
);
// --- disparity-scope: auto-vergence control loop (split-node topology) -----
// The session composes GENERAL-PURPOSE bricks: slice (the fovea crop brick
// under session-owned ids) + scale (the ScaleStream brick) + template-match
// workers. Seams injected so the session unit-tests without native core.
// Real d.ts types (`ScaleParams` matches the seam's own union) via a `typeof
// Aravis` Pick — no hand-mirrored shadow interface.
const aravisScale: Pick<
  typeof Aravis,
  "attachScalePipe" | "setScaleParams" | "detachScalePipe" | "scaleProbeAll"
> = Aravis;
const sliceSeam: import("./slice-pipe.js").SlicePipeSeam = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (src, id, opts) => aravisFovea.attachFoveaPipe(src, id, opts),
  steer: (id, rect) => void aravisFovea.setFoveaRect(id, rect),
  detach: (id) => aravisFovea.detachFoveaPipe(id),
};
const scaleSeam: import("./scale-pipe.js").ScalePipeSeam = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (src, id, params) => aravisScale.attachScalePipe(src, id, params),
  retune: (id, params) => void aravisScale.setScaleParams(id, params),
  detach: (id) => aravisScale.detachScalePipe(id),
};
// The scale bricks' meters — same sibling-probe shape as converter/undistort/
// fovea (keys = node ids, folded onto the graph badges).
registerNativeProbe(
  () => aravisScale.scaleProbeAll() as unknown as Record<string, WorkloadSnapshot>,
);
// Stereo SGBM + heatmap bricks (stereo-disparity-and-heatmap-nodes): the
// center view's on-demand disparity chain. Same cast/seam/probe pattern.
const aravisStereo = Aravis as unknown as {
  attachStereoPipe(
    leftPipeId: string,
    rightPipeId: string,
    pipeId: string,
    params: unknown,
  ): void;
  setStereoParams(pipeId: string, params: unknown): boolean;
  detachStereoPipe(pipeId: string): void;
  stereoProbeAll(): Record<string, unknown>;
  attachHeatmapPipe(sourcePipeId: string, pipeId: string, params: unknown): void;
  setHeatmapParams(pipeId: string, params: unknown): boolean;
  detachHeatmapPipe(pipeId: string): void;
  heatmapProbeAll(): Record<string, unknown>;
  attachCompositePipe(
    leftPipeId: string,
    rightPipeId: string,
    pipeId: string,
    params: unknown,
  ): void;
  setCompositeParams(pipeId: string, params: unknown): boolean;
  detachCompositePipe(pipeId: string): void;
  compositeProbeAll(): Record<string, unknown>;
};
const stereoSeam: import("./stereo-pipe.js").StereoPipeSeam = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (l, r, id, params) => aravisStereo.attachStereoPipe(l, r, id, params),
  retune: (id, params) => void aravisStereo.setStereoParams(id, params),
  detach: (id) => aravisStereo.detachStereoPipe(id),
};
const heatmapSeam: import("./heatmap-pipe.js").HeatmapPipeSeam = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (src, id, params) => aravisStereo.attachHeatmapPipe(src, id, params),
  retune: (id, params) => void aravisStereo.setHeatmapParams(id, params),
  detach: (id) => aravisStereo.detachHeatmapPipe(id),
};
const compositeSeam: import("./composite-pipe.js").CompositePipeSeam = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (l, r, id, params) => aravisStereo.attachCompositePipe(l, r, id, params),
  retune: (id, params) => void aravisStereo.setCompositeParams(id, params),
  detach: (id) => aravisStereo.detachCompositePipe(id),
};
registerNativeProbe(
  () => aravisStereo.stereoProbeAll() as unknown as Record<string, WorkloadSnapshot>,
);
registerNativeProbe(
  () => aravisStereo.heatmapProbeAll() as unknown as Record<string, WorkloadSnapshot>,
);
registerNativeProbe(
  () => aravisStereo.compositeProbeAll() as unknown as Record<string, WorkloadSnapshot>,
);

// --- manual-control: manual steering + capture + recording ----------------
// Center-tile native views (spec §views) share the disparity-scope seams.
const manualControl = hub.add(
  manualControlSession(
    asBroker(Pipe),
    undistortSeam,
    rawPipes,
    stereoSeam,
    heatmapSeam,
    compositeSeam,
  ),
);

// --- mirror-link: fovea scan patterns on the MCU trajectory ----------------
// A stripped manual-control: owns the triple, steers from the center view, and
// records the raw L/C/R streams — the same broker / undistort seam / raw-pipe
// registry / compress seam its template receives. The scan itself runs on the
// controller (an uploaded CMD_TRAJECTORY whose markers trigger the foveas), so
// no host-side pose generator is injected (docs/spec/application/mirror-link.md#actuation).
// The triangle scan's per-frame VERTICAL FLIP brick (FlipStream,
// docs/spec/orchestration/core-streams.md#flip-stream): chained on a fovea convert pipe, it
// flips the frames matched to a falling-sweep marker anchor. Same seam shape as
// slice/scale — advertise/unadvertise from the pipe session handle, the rest
// from `Aravis.*` (real d.ts types via a `typeof Aravis` Pick).
const aravisFlip: Pick<
  typeof Aravis,
  "attachFlipPipe" | "pushFlipAnchor" | "flipProbe" | "detachFlipPipe" | "flipProbeAll"
> = Aravis;
const flipSeam: import("./flip-pipe.js").FlipPipeSeam = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  attach: (src, id, opts) => void aravisFlip.attachFlipPipe(src, id, opts),
  pushAnchor: (id, anchor) => void aravisFlip.pushFlipAnchor(id, anchor),
  probe: (id) => aravisFlip.flipProbe(id),
  detach: (id) => void aravisFlip.detachFlipPipe(id),
};
// The flip bricks' meters — same sibling-probe shape as the scale bricks.
registerNativeProbe(
  () => aravisFlip.flipProbeAll() as unknown as Record<string, WorkloadSnapshot>,
);
const mirrorLink = mirrorLinkSession(
  asBroker(Pipe),
  undistortSeam,
  rawPipes,
  sliceSeam,
  scaleSeam,
  compressSeam,
  flipSeam,
);
hub.add(mirrorLink);

const multiFovea = hub.add(
  multiFoveaSession(
    asBroker(Pipe),
    undistortSeam,
    {
      rawPipes,
      compress: compressSeam,
      finished: (foveaPath) =>
        process.parentPort?.postMessage({ type: "recording:finished", path: foveaPath }),
    },
  ),
);

const disparityScope = hub.add(
  disparityScopeSession(
    asBroker(Pipe),
    undistortSeam,
    sliceSeam,
    scaleSeam,
    stereoSeam,
    heatmapSeam,
    compositeSeam,
    rawPipes,
    // record_compression="zlib": route ALL recorded raw streams through the
    // per-frame zlib brick (the recorder consumes the /zlib sibling).
    compressSeam,
  ),
);

// --- split-tracking: two INDEPENDENT single-eye visual servos (calibrate-
// extrinsic scaffold + per-eye disparity-scope tracker/Jacobian). Owns the
// triple; mirrors what manual-control/calibrate-extrinsic receive: the pipe
// broker, the undistort seam (L/R homography + C intrinsic pipes), the shared
// raw-pipe registry (capture + recording), and the zlib compress seam.
const splitTracking = hub.add(
  splitTrackingSession(asBroker(Pipe), undistortSeam, rawPipes, compressSeam),
);

// --- calibrate-intrinsic: per-camera checkerboard/marker calibration -------
const calibrateIntrinsic = hub.add(
  calibrateIntrinsicSession(asBroker(Pipe), rawPipes, compressSeam),
);

// --- calibrate-dynamics: live pulsed-LED mirror calibration --------------
const calibrateDynamics = hub.add(calibrateDynamicsSession(asBroker(Pipe), rawPipes));

// --- calibrate-drift: per-fovea drift measurement -------------------------
const calibrateDrift = hub.add(calibrateDriftSession(asBroker(Pipe), rawPipes, compressSeam));

// --- calibrate-distortion: projector-alignment/homography check -----------
const calibrateDistortion = hub.add(
  calibrateDistortionSession(asBroker(Pipe), rawPipes, compressSeam),
);

// --- calibrate-extrinsic: extrinsic calibration wizard --------------------
const calibrateExtrinsic = hub.add(
  calibrateExtrinsicSession(asBroker(Pipe), rawPipes, compressSeam),
);

// Container playback lives entirely inside the viewer window (src/viewer/
// worker.ts via preload-viewer) and never touches this process — playback
// survives orchestrator restarts by construction.

// Camera-owning sessions — the force-idle set shared by `system.releaseCameras`
// and the multi-window drain path below.
const cameraOwning: ServerSession<any>[] = [
  liveview,
  manageCameras,
  manualControl,
  mirrorLink,
  multiFovea,
  disparityScope,
  splitTracking,
  calibrateIntrinsic,
  calibrateDrift,
  calibrateDynamics,
  calibrateDistortion,
  calibrateExtrinsic,
];

// --- system: process-wide concerns + camera handoff for non-migrated modules
const system = hub.add(
  systemSession(
    () => cameraOwning,
    () => hub.frameStatsSnapshot(),
    // The live node graph rides perfSnapshot — pipes from the native
    // enumerator (exact bytesTotal for MB/s), stats from the same probed
    // workloads map, session wiring via registerGraphWiring, and the
    // REAL-REPORT layer (Topology.report() + any registered JS sources)
    // replacing adapter synthesis by id (unified-topology).
    (workloads) =>
      buildTopology({
        listPipes: () => Pipe.list(),
        workloads: () => workloads,
        reports: nodeReports,
      }),
  ),
);

// Disposable-orchestrator: surface the hardware-clear WAIT as a named
// spin-up step on the `system` session so a subscribed app window shows WHY
// spin-up pauses (AppWindow observes system status alongside its own). The step
// appears only while an acquisition is actually blocked on the gate and clears
// the moment main grants hardware-clear.
const HW_WAIT_STEP = {
  id: "hardware-clear",
  label: "Waiting for previous session to release hardware…",
} as const;
let hwWaitMonitor: ReturnType<ServerSession<any>["progressMonitor"]> | null = null;
onHardwareWaitChange((waiting) => {
  if (waiting && !hwWaitMonitor) {
    hwWaitMonitor = system.progressMonitor([HW_WAIT_STEP]);
    hwWaitMonitor.start(HW_WAIT_STEP.id);
  } else if (!waiting && hwWaitMonitor) {
    hwWaitMonitor.complete();
    hwWaitMonitor = null;
  }
});

if (Number.isFinite(forkTs)) span("boot.sessionsRegistered", Date.now() - forkTs);

// --- multi-window drain ----------------------------------------------------
// Main asks us to idle every camera-owning session before spawning the next
// app window ("closed" = session-idle-drained, not window-destroyed). Refuse
// — draining NOTHING — if any session reports busy (mid-capture/recording);
// otherwise release every session's resources, await their async idles, and let
// `releaseAll()` backstop any handle outside session control (same order as
// `system.releaseCameras`).
async function drainForWindowSwitch(): Promise<{ ok: boolean; reason?: string }> {
  for (const s of cameraOwning) {
    const reason = s.busyReason();
    if (reason) return { ok: false, reason: `${s.name}: ${reason}` };
  }
  for (const s of cameraOwning) s.releaseResources();
  await Promise.all(cameraOwning.map((s) => s.drained()));
  await releaseAll();
  return { ok: true };
}

// --- hardware quiescence (safety invariant) --------------------------------
// The MEMS controller must never stay energized and no camera may stay
// streaming past this process's life, no matter how it ends. This is the
// GRACEFUL half, run on main's `shutdown` message (app quit) and on uncaught
// errors. The crash half (SIGABRT/SIGSEGV, where nothing here runs) is main's
// janitor process — it fires whenever we exit without posting `quiesced`.

/** A recording may take this long to finalize once the mirrors are safe. */
const FINALIZE_DRAIN_MS = 30_000;
const DRAIN_MS = 1_500;
const RELEASE_MS = 1_000;

/** Disarm the mirrors first, then drain camera-owning sessions, then release
 *  every camera. Once the mirrors are safe a session still finalizing a
 *  recording is reported to main, which then extends only its reap deadline. */
async function drainAndQuiesce(): Promise<{ disarmed: boolean; released: boolean }> {
  const disarmed = await quiesceController().catch((e) => {
    console.error("[shutdown] MEMS disable failed:", e);
    return false;
  });
  const finalizing = cameraOwning.some((s) => s.busyReason() !== null);
  if (disarmed && finalizing) {
    try {
      process.parentPort.postMessage({ type: "finalizing" });
    } catch {
      /* parent may already be gone */
    }
  }
  try {
    for (const s of cameraOwning) s.releaseResources();
    await Promise.race([
      Promise.all(cameraOwning.map((s) => s.drained())).then(mirrorLink.closeCheckerCollections),
      new Promise((r) => setTimeout(r, disarmed && finalizing ? FINALIZE_DRAIN_MS : DRAIN_MS)),
    ]);
  } catch {
    /* drain is best-effort on the way out */
  }
  return { disarmed, released: await releaseCameras() };
}

/** True once every camera is closed; an instance never granted hardware-clear
 *  opened none. */
async function releaseCameras(): Promise<boolean> {
  if (!hardwareCleared()) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      closeRegistry().then(() => true),
      new Promise<boolean>((r) => { timer = setTimeout(() => r(false), RELEASE_MS); }),
    ]);
  } catch (e) {
    console.error("[shutdown] camera release failed:", e);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let quiescing = false;
/** GRACEFUL shutdown (main's `shutdown` message): disarm, drain, release, then
 *  post the clean-exit ACK and WAIT — main reaps us (kill) once it records the
 *  ack. Anything short of a confirmed disarm and camera release posts no ack
 *  and exits, so main runs the janitor. */
function quiesceAndAck(): void {
  if (quiescing) return;
  quiescing = true;
  void (async () => {
    const { disarmed, released } = await drainAndQuiesce();
    if (!disarmed || !released) return exit();
    try {
      process.parentPort.postMessage({ type: "quiesced" });
    } catch {
      /* parent may already be gone */
    }
    // No process.exit here — main's kill() (→ SIGTERM below) reaps us after it
    // has the ack.
  })();
}

/** COLD / CRASH exit: disarm hardware, then die. Posts NO ack, so main treats
 *  the exit as crash/killed and its janitor backstops. Used by uncaught JS
 *  errors and a cold SIGTERM (killed without a prior `shutdown`). */
function quiesceAndExit(): void {
  if (quiescing) return;
  quiescing = true;
  void drainAndQuiesce().finally(exit);
}

/** An un-acked exit. `process.exit` can hang on a wedged native writer and
 *  nothing in main bounds a live instance, so the process kills itself; main's
 *  janitor then sweeps the mirrors and cameras. */
function exit(): void {
  process.kill(process.pid, "SIGKILL");
}

// No headless park: with no app window there is no hardware instance at all —
// the process is disposed on the last owned window's close, so there is nothing
// to park. The enumerate-only probe (orchestrator/probe.ts) holds no hardware
// and feeds Welcome instead.

// A JS-level CRASH must still leave the hardware safe — quiesce, then die
// nonzero (main's janitor stays as the backstop for native aborts, which
// never reach these handlers).
process.on("uncaughtException", (err) => {
  console.error("[orchestrator] uncaughtException:", err);
  quiesceAndExit();
});
// A rejection is NOT a crash: teardown paths (worker termination, dropped
// pipes on app exit) reject benignly. Exiting here would turn every sub-app
// exit into an orchestrator death + janitor sweep — log loudly, surface to
// renderers, keep running.
process.on("unhandledRejection", (reason) => {
  console.error("[orchestrator] unhandledRejection:", reason);
  hub.reportError("unhandledRejection", String(reason));
});

// --- accept renderer connections brokered by the main process ------------
let firstPort = true;
const agentRuntime = new AgentRuntime(hub);
process.parentPort.on("message", (e) => {
  if (e.data?.type === "agent:request") {
    const { id, operation } = e.data as { id: number; operation: AgentOperation };
    void respondAgentRequest(
      operation => agentRuntime.request(operation),
      message => process.parentPort.postMessage(message),
      id, operation,
    );
    return;
  }
  const data = e.data as
    | { type?: string; id?: number; windowId?: string | null }
    | null;
  if (data?.type === "shutdown") {
    quiesceAndAck();
    return;
  }
  // Disposable-orchestrator gate: main confirmed the previous
  // hardware instance released the devices — open the acquisition gate. Deferred
  // camera-owning activations + controller.connect proceed from here.
  if (data?.type === "hardware-clear") {
    signalHardwareClear();
    return;
  }
  if (data?.type === "window:drain") {
    const id = data.id ?? 0;
    void drainForWindowSwitch()
      .catch((err) => ({ ok: false, reason: String(err) }))
      .then((result) =>
        process.parentPort.postMessage({ type: "window:drain-result", id, ...result }),
      );
    return;
  }
  // main reports a BrowserWindow destroyed — the authoritative teardown
  // signal for per-window state (`win/<windowId>/...` composition).
  if (data?.type === "window:closed") {
    if (typeof data.windowId === "string") hub.windowClosed(data.windowId);
    return;
  }
  if (firstPort && e.ports.length > 0) {
    firstPort = false;
    if (Number.isFinite(forkTs)) span("boot.firstPortAttached", Date.now() - forkTs);
  }
  // The connect handoff carries the sender window's stable id — the Hub
  // tags each channel so sessions can key per-window behavior on it.
  for (const port of e.ports) hub.attach(port, { windowId: data?.windowId });
});

// Orderly shutdown: release session resources (cameras, serial, intervals) then
// the native module. `core` is imported eagerly so `cleanup()` is synchronous —
// an async import cannot complete as the process is tearing down.
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  agentRuntime.dispose();
  hub.shutdown();
  cleanup?.();
}
process.on("SIGTERM", () => {
  // main's REAP signal. After a graceful `shutdown` we already drained,
  // disarmed, and posted `quiesced` (the process idled waiting for this) — so
  // just exit cleanly. A COLD SIGTERM (killed without a prior `shutdown`)
  // disarms first; main's janitor still backstops a wedge. Either way the
  // ack-based decision main already made stands (code is ignored there).
  if (quiescing) {
    shutdown();
    process.exit(0);
  } else {
    quiesceAndExit();
  }
});
process.on("exit", shutdown);
