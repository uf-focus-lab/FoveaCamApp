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
import { pipeSession, asBroker } from "./pipe-session.js";
import { createRawPipeRegistry } from "./raw-pipe.js";
import type { UndistortPipeSeam } from "./undistort-pipe.js";
import { buildTopology } from "./graph-topology.js";
import { registerNodeReports, nodeReports } from "./native-probes.js";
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

const pipeBroker = pipeSession({
  broker: asBroker(Pipe),
  onChannelClosed: (fn) => hub.onChannelClosed(fn),
});
hub.add(pipeBroker.session);

const brickPipes = {
  advertise: pipeBroker.advertise,
  unadvertise: pipeBroker.unadvertise,
  detach: (id: string) => void Aravis.detachBrick(id),
};
setRegistryPipeSeam({
  ...brickPipes,
  attach: (camera, id) => void Aravis.attachBrick("convert", id, { camera }),
});
const undistortSeam: UndistortPipeSeam = {
  ...brickPipes,
  attach: (source, id, params) =>
    void Aravis.attachBrick("undistort", id, { inputs: [source], params }),
};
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

const rawPipes = createRawPipeRegistry({
  ...brickPipes,
  attach: (kind, camera, id) => void Aravis.attachBrick(kind, id, { camera }),
  detach: (_kind, id) => brickPipes.detach(id),
});
const compressSeam: import("./compress-pipe.js").CompressPipeSeam = {
  ...brickPipes,
  attach: (source, id, params) =>
    void Aravis.attachBrick("compress", id, { inputs: [source], params }),
};
const sliceSeam: import("./slice-pipe.js").SlicePipeSeam = {
  ...brickPipes,
  attach: (source, id, params) =>
    void Aravis.attachBrick("fovea", id, { inputs: [source], params }),
  steer: (id, rect) => void Aravis.setBrickParams(id, { rect }),
};
const scaleSeam: import("./scale-pipe.js").ScalePipeSeam = {
  ...brickPipes,
  attach: (source, id, params) =>
    void Aravis.attachBrick("scale", id, { inputs: [source], params }),
  retune: (id, params) => void Aravis.setBrickParams(id, params),
};
const stereoSeam: import("./stereo-pipe.js").StereoPipeSeam = {
  ...brickPipes,
  attach: (left, right, id, params) =>
    void Aravis.attachBrick("stereo", id, { inputs: [left, right], params }),
  retune: (id, params) => void Aravis.setBrickParams(id, params),
};
const heatmapSeam: import("./heatmap-pipe.js").HeatmapPipeSeam = {
  ...brickPipes,
  attach: (source, id, params) =>
    void Aravis.attachBrick("heatmap", id, { inputs: [source], params }),
  retune: (id, params) => void Aravis.setBrickParams(id, params),
};
const compositeSeam: import("./composite-pipe.js").CompositePipeSeam = {
  ...brickPipes,
  attach: (left, right, id, params) =>
    void Aravis.attachBrick("composite", id, { inputs: [left, right], params }),
  retune: (id, params) => void Aravis.setBrickParams(id, params),
};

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
const flipSeam: import("./flip-pipe.js").FlipPipeSeam = {
  ...brickPipes,
  attach: (source, id, params) =>
    void Aravis.attachBrick("flip", id, { inputs: [source], params }),
  pushAnchor: (id, anchor) => void Aravis.pushFlipAnchor(id, anchor),
  probe: (id) => Aravis.flipProbe(id),
};
const alternatingSeam: import("./alternating-pipe.js").AlternatingPipeSeam = {
  ...brickPipes,
  attach: (source, id, periodNs) =>
    void Aravis.attachBrick("alternating", id, { inputs: [source], params: { periodNs } }),
};
const rasterStackSeam: import("./raster-stack-pipe.js").RasterStackPipeSeam = {
  ...brickPipes,
  attach: (source, id, params) =>
    void Aravis.attachBrick("raster-stack", id, { inputs: [source], params }),
};
const mirrorLink = mirrorLinkSession(
  asBroker(Pipe),
  undistortSeam,
  rawPipes,
  sliceSeam,
  scaleSeam,
  compressSeam,
  flipSeam,
  alternatingSeam,
  rasterStackSeam,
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
  calibrateDistortionSession(asBroker(Pipe), rawPipes, undistortSeam, Aravis.pushHomography, compressSeam),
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
