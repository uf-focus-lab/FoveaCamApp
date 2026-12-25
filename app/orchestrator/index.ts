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
import { attachConnector } from "./connector-link.js";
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
import { motionNode } from "./motion-node.js";
import { createTeardown } from "./teardown.js";
import { postToMain } from "./main-link.js";
import type { MainToInstance } from "../lib/orchestrator/instance-messages.js";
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
// registry ages) joins the owner-applied frame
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
hub.add(liveViewSession());

// --- manage-cameras: per-camera config + preview -------------------------
hub.add(manageCamerasSession());

// --- controller: serial MEMS mirror device (dormant until `connect`) ------
// Create the long-lived motion node up front: it registers the `controller`
// graph node before any session's PID edges, so the declared node wins over a
// synthesized placeholder. The session binds/unbinds the device.
motionNode();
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
hub.add(
  manualControlSession(
    asBroker(Pipe),
    undistortSeam,
    rawPipes,
    stereoSeam,
    heatmapSeam,
    compositeSeam,
  ),
);

// --- mirror-link: streamed fovea scan patterns -----------------------------
// Mirror Link streams its scans through the motion node; these seams build
// its scan-specific preview pipes (docs/spec/application/mirror-link.md).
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
  alternatingSeam,
  rasterStackSeam,
);
hub.add(mirrorLink);

hub.add(
  multiFoveaSession(
    asBroker(Pipe),
    undistortSeam,
    {
      rawPipes,
      compress: compressSeam,
      finished: (foveaPath) =>
        postToMain({ type: "recording:finished", path: foveaPath }),
    },
  ),
);

hub.add(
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
hub.add(
  splitTrackingSession(asBroker(Pipe), undistortSeam, rawPipes, compressSeam),
);

// --- calibrate-intrinsic: per-camera checkerboard/marker calibration -------
hub.add(
  calibrateIntrinsicSession(asBroker(Pipe), rawPipes, compressSeam),
);

// --- calibrate-dynamics: live pulsed-LED mirror calibration --------------
hub.add(calibrateDynamicsSession(asBroker(Pipe), rawPipes));

// --- calibrate-drift: per-fovea drift measurement -------------------------
hub.add(calibrateDriftSession(asBroker(Pipe), rawPipes, compressSeam));

// --- calibrate-distortion: projector-alignment/homography check -----------
hub.add(
  calibrateDistortionSession(asBroker(Pipe), rawPipes, undistortSeam, Aravis.pushHomography, compressSeam),
);

// --- calibrate-extrinsic: extrinsic calibration wizard --------------------
hub.add(
  calibrateExtrinsicSession(asBroker(Pipe), rawPipes, compressSeam),
);

// Container playback lives entirely inside the viewer window (src/viewer/
// worker.ts via preload-viewer) and never touches this process — playback
// survives orchestrator restarts by construction.

// --- system: process-wide concerns + camera handoff for non-migrated modules
const system = hub.add(
  systemSession(
    () => hub.hardwareSessions(),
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
    () => hub.controlMeter.snapshot(),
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
  const sessions = hub.hardwareSessions();
  for (const s of sessions) {
    const reason = s.busyReason();
    if (reason) return { ok: false, reason: `${s.name}: ${reason}` };
  }
  for (const s of sessions) s.releaseResources();
  await Promise.all(sessions.map((s) => s.drained()));
  await releaseAll();
  return { ok: true };
}

// --- hardware quiescence (safety invariant) --------------------------------
// The MEMS controller must never stay energized and no camera may stay
// streaming past this process's life, no matter how it ends. This is the
// GRACEFUL half, run on main's `shutdown` message (app quit) and on uncaught
// errors. The crash half (SIGABRT/SIGSEGV, where nothing here runs) is main's
// janitor process — it fires whenever we exit without posting `quiesced`.

const teardown = createTeardown({
  disarm: () => quiesceController(),
  sessions: () => hub.hardwareSessions(),
  afterDrain: () => mirrorLink.closeCheckerCollections(),
  camerasGranted: hardwareCleared,
  closeCameras: closeRegistry,
  post: postToMain,
  // `process.exit` can hang on a wedged native writer and nothing in main bounds
  // a live instance; main's janitor sweeps the mirrors and cameras after it.
  die: () => process.kill(process.pid, "SIGKILL"),
});

// No headless park: with no app window there is no hardware instance at all —
// the process is disposed on the last owned window's close, so there is nothing
// to park. The enumerate-only probe (orchestrator/probe.ts) holds no hardware
// and feeds Welcome instead.

// A JS-level CRASH must still leave the hardware safe — quiesce, then die
// nonzero (main's janitor stays as the backstop for native aborts, which
// never reach these handlers).
process.on("uncaughtException", (err) => {
  console.error("[orchestrator] uncaughtException:", err);
  void teardown.run("uncaught");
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
const receiveConnector = attachConnector(hub, postToMain);
process.parentPort.on("message", (e) => {
  const message = e.data as MainToInstance;
  switch (message.type) {
    case "connector":
      return void receiveConnector(message);
    case "agent:request":
      return void respondAgentRequest(
        operation => agentRuntime.request(operation), postToMain, message.id, message.operation,
      );
    case "shutdown":
      return void teardown.run("requested");
    // The previous hardware instance released the devices: deferred camera
    // activations and controller.connect proceed.
    case "hardware-clear":
      return signalHardwareClear();
    case "window:drain":
      return void drainForWindowSwitch()
        .catch((err) => ({ ok: false, reason: String(err) }))
        .then((result) => postToMain({ type: "window:drain-result", id: message.id, ...result }));
    // The authoritative teardown signal for per-window state
    // (`win/<windowId>/...` composition).
    case "window:closed":
      return hub.windowClosed(message.windowId);
    case "channel:connect":
      if (firstPort && e.ports.length > 0) {
        firstPort = false;
        if (Number.isFinite(forkTs)) span("boot.firstPortAttached", Date.now() - forkTs);
      }
      // The window's stable id keys the sessions' per-window behaviour.
      for (const port of e.ports) hub.attach(port, { windowId: message.windowId });
      return;
    // store-hub.ts listens for these itself.
    case "store:res":
    case "store:changed":
      return;
    default:
      message satisfies never;
  }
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
  if (teardown.running) {
    teardown.reaped();
    shutdown();
    process.exit(0);
  } else {
    void teardown.run("terminated");
  }
});
process.on("exit", shutdown);
