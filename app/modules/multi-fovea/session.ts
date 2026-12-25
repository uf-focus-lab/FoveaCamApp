// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { guardedAsync, report } from "@orchestrator/diagnostics";
import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import { loadIntrinsic, type CalibratedTriple } from "@orchestrator/calibration";
import { activeController } from "@orchestrator/controller";
import { motionNode } from "@orchestrator/motion-node";
import { openMotionLease } from "@orchestrator/motion-session";
import { openTriple } from "@orchestrator/triple-app";
import { watchStreamFaults } from "@orchestrator/stream-faults";
import { registerNativeProbe } from "@orchestrator/native-probes";
import { drawGraph, ownGraph } from "@orchestrator/graph";
import { sizeOf } from "@orchestrator/graph-nodes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { matToArray } from "@lib/mat";
import { resolveBaseline } from "@lib/calibration-data";
import { cameraConfigPath } from "@orchestrator/camera";
import { read, subscribe, update } from "@orchestrator/store-hub";
import { normalizeJumpMs, normalizeQuality, TOUR_PREFERENCES, tourJumps } from "./planner/jumps";
import { persistState } from "@orchestrator/persist-keys";
import { multiFovea, type RawFoveaPreview } from "./contract";
import { multiFoveaGraph, packedView, trackerNode } from "./graph";
import { createMultiFoveaRecording } from "./recording";
import { RollingSession } from "./planner/live";
import { steeringField } from "./planner/field";
import { foveaGains } from "./planner/gains";
import { verticalScanFov } from "@modules/mirror-link/amplitude";
import { foveaFootprintOnWide } from "@lib/vergence/display-geometry";
import { WideCameraControls } from "./wide-controls";
import { stereoProjection } from "./planner/vergence";
import * as Tracker from "core/Tracker";
import type { Camera } from "core/Aravis";
import { Protocol } from "core/Controller";
import { EYES, type Eye } from "@lib/eyes";
import { RollingStats } from "@lib/util/rolling";

const CALIBRATION_WAIT_MS = 5000;
/** Only `motion_out` is consumed; predictions run at the slowest rate. */
const IMM_PREDICTION_RATE_HZ = 60;
const MOTION_TRACK = { kind: "analysis", schema: "motion" } as const;

type TrackIterator = ReturnType<Tracker.MultiKcfTracker[typeof Symbol.asyncIterator]>;

export default function multiFoveaSession(finished: (foveaPath: string) => void = () => {}): ServerSession<typeof multiFovea> {
  return defineResourceSession("multi-fovea", multiFovea, (s) => {
    const preferences = persistState(s, { read, update }, TOUR_PREFERENCES, { tour_jump_ms: normalizeJumpMs, tour_quality: normalizeQuality });
    let triple: CalibratedTriple | null = null;
    let rolling: RollingSession | null = null;
    let wideControls: WideCameraControls | null = null;
    let ready = false;
    const unavailable = { ok: false, reason: "A calibrated triple and rolling controller are required" } as const;
    let trackingFailure: string | null = null;
    const trackMs = new RollingStats(0.9, 2, "ms");
    let lastTrackEmit = 0;
    let recording: ReturnType<typeof createMultiFoveaRecording> | undefined;

    function wideCameraMeta(): Record<string, unknown> | null {
      const und = triple?.undistort;
      if (!und) return null;
      const cal = und.calibration;
      const meta: Record<string, unknown> = {
        sensor_size: cal.sensor_size,
        camera_matrix: matToArray(cal.camera_matrix),
        dist_coeffs: matToArray(cal.dist_coeffs),
        focal: und.focal,
        center: und.center,
        fov: und.fov,
      };
      // Per-triple baseline (mm) rides alongside the intrinsics for the
      // depth readout (additive; old containers → viewer shows "—").
      if (triple?.baselineMm != null) meta.baseline_mm = triple.baselineMm;
      return meta;
    }

    function recorder() {
      return createMultiFoveaRecording({
        connectors: () => s.connectors,
        cameras: () => triple && { L: triple.leases.L.camera, C: triple.leases.C.camera, R: triple.leases.R.camera },
        wideCamera: wideCameraMeta,
        compressStreams: () => ({ ...s.state.record_compress }),
        finished,
        telemetry: (patch) => s.telemetry(patch),
      });
    }

    function busy() {
      if (rolling?.phase === "stopping") return "Stopping rolling visits";
      return recording?.active ? "recording in progress" : null;
    }

    async function consumeTracker(iterator: TrackIterator, scope: ResourceScope): Promise<void> {
      while (!scope.cancelled) {
        const next = await iterator.next();
        if (scope.cancelled) return;
        if (next.done) throw new Error("Result stream ended unexpectedly");
        const batch = next.value;
        const wide = triple?.leases.C.camera.clockCalibration;
        // Calibrated cameras provide wide timestamps in the host clock domain.
        // Keep a bounded holdover across two missed 30 s refresh periods.
        const clockIssue = !wide || wide.jitterNs >= 1_000_000n ? "Wide camera clock uncalibrated"
          : wide.ageNs > 90_000_000_000n ? "Wide camera clock calibration expired"
          : !batch.deviceTimestamp ? "Wide frame timestamp missing" : null;
        rolling?.onTrackBatch(batch, clockIssue);
        const elapsed = batch.targets.reduce((sum, row) => sum + row.updateMs, 0);
        if (elapsed <= 0) continue;
        trackMs.push(elapsed);
        const now = performance.now();
        if (now - lastTrackEmit >= 1000) {
          lastTrackEmit = now;
          s.telemetry({ perf: { trackMs: { mean: trackMs.mean, max: trackMs.max } } });
          trackMs.resetMax();
        }
      }
    }

    function subscribeTracker(tracker: Tracker.MultiKcfTracker, scope: ResourceScope) {
      const iterator = tracker[Symbol.asyncIterator]();
      let closed: Promise<void> | undefined;
      function close() {
        return closed ??= Promise.resolve().then(async () => { await iterator.return(); });
      }
      const consumer = consumeTracker(iterator, scope).catch(async error => {
        if (scope.cancelled) return;
        const reason = `Wide camera tracking failed (${error instanceof Error ? error.message : String(error)})`;
        trackingFailure = reason;
        ready = false;
        const halted = Promise.allSettled([close(), rolling?.stop()]);
        s.telemetry({ ready });
        s.fail(reason);
        const [queue, run] = await halted;
        if (scope.cancelled) return;
        rolling?.markUnavailable(reason);
        if (queue.status === "rejected") report("multi-fovea", `Could not close tracking results (${String(queue.reason)})`);
        if (run.status === "rejected") report("multi-fovea", `Could not stop rolling visits (${String(run.reason)})`);
      }).catch(error => {
        if (!scope.cancelled) report("multi-fovea", `Could not handle tracking failure (${String(error)})`);
      });
      scope.defer(async () => {
        // The queue settles pending reads when closed.
        await close();
        await consumer;
      });
    }

    async function activateSession(scope: ResourceScope): Promise<void> {
      // Progress monitor: an early-return leaves the list FROZEN at its step;
      // the scope's idle teardown clears it.
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "calibration", label: "Loading calibration" },
        { id: "trackers", label: "Starting trackers" },
        { id: "controller", label: "Wiring controller" },
      ]);
      monitor.start("lease");
      const t = await openTriple(scope, s);
      if (!t) return; // frozen at "Leasing cameras" — honest (contention/fail)
      monitor.done("lease");
      triple = t;
      const controls = new WideCameraControls(t.leases.C.camera);
      wideControls = controls;
      const publishControls = () => s.telemetry({ wideControls: controls.snapshot() });
      publishControls();
      scope.defer(() => {
        controls.restore();
        wideControls = null;
      });
      scope.defer(subscribe(cameraConfigPath(t.leases.C.camera), publishControls));
      scope.defer(() => {
        triple = null;
      });
      monitor.start("calibration");
      const graph = ownGraph(scope, "multi-fovea");
      graph.apply(multiFoveaGraph(t, false));
      if (t.undistort) {
        s.setState("undistortPipe", nodeId.undistort(t.leases.C.camera.serial));
        scope.defer(() => s.setState("undistortPipe", null));
      }
      monitor.done("calibration");

      const size = sizeOf(t.leases.C.camera);
      s.telemetry({ size });
      watchStreamFaults("multi-fovea", t.leases, scope, streamFaults => s.telemetry({ streamFaults }));

      monitor.start("trackers");
      const name = trackerNode(t);
      const tracker = t.undistort ? Tracker.multiTracker(name) : null;
      monitor.done("trackers");

      monitor.start("controller");
      if (t.undistort && tracker) {
        const zoom = (eye: "L" | "R") => t.zoomOverride ?? t.magnification?.[eye];
        const footprint = (eye: "L" | "R") => {
          return foveaFootprintOnWide(sizeOf(t.leases[eye].camera), zoom(eye) ?? 1);
        };
        const baselineMm = resolveBaseline(t.baselineMm);
        const { focal, center } = t.undistort;
        const pinhole = { fx: focal.x, fy: focal.y, cx: center.x, cy: center.y };
        const field = steeringField(size, t.undistort.center, t.undistort.focal,
          { L: footprint("L"), R: footprint("R") }, t.conv.A2V, Protocol.Limits.DIFFERENTIAL_VOLTS);
        const foveaFov = async (eye: "L" | "R") => {
          const intrinsic = await loadIntrinsic(t.leases[eye].camera).catch(() => null);
          const fov = intrinsic?.undistort?.fov;
          const valid = (value?: number) => value && value > 0 && value <= Math.PI ? value : null;
          const footprint = field.footprint[eye];
          return {
            x: valid(fov?.x) ?? (zoom(eye) ? verticalScanFov(field.focal.x, footprint.width) : null),
            y: valid(fov?.y) ?? (zoom(eye) ? verticalScanFov(field.focal.y, footprint.height) : null),
          };
        };
        const [leftFov, rightFov] = await Promise.all([foveaFov("L"), foveaFov("R")]);
        field.foveaFov = {};
        if (leftFov.x && leftFov.y) field.foveaFov.L = { x: leftFov.x, y: leftFov.y };
        if (rightFov.x && rightFov.y) field.foveaFov.R = { x: rightFov.x, y: rightFov.y };
        field.foveaFocalPx = {};
        for (const eye of ["L", "R"] as const) {
          const magnification = zoom(eye);
          if (magnification && magnification > 0) field.foveaFocalPx[eye] = field.focal.x * magnification;
        }
        if (scope.cancelled) return;
        const gains = foveaGains(t.leases);
        s.telemetry({ rollingRegion: field, foveaGains: gains });
        const releasePreviews = () => {
          graph.apply(multiFoveaGraph(t, false));
          s.telemetry({ rawFoveaPreview: null });
        };
        rolling = new RollingSession({
          async acquireMotion(aim) {
            if (!activeController()?.connected) throw new Error("Connect the controller");
            const motion = openMotionLease({ owner: "multi-fovea", from: name, triple: t, aim });
            try {
              await motion.ready(CALIBRATION_WAIT_MS);
            } catch (error) {
              await motion.release();
              throw error;
            }
            return motion;
          },
          probe: () => motionNode().probeFor("multi-fovea"),
          gains,
          stereoProjection: stereoProjection(t),
          leases: t.leases,
          wideClockReady: () => {
            const clock = t.leases.C.camera.clockCalibration;
            return !!clock && clock.jitterNs < 1_000_000n && clock.ageNs <= 90_000_000_000n;
          },
          wide: {
            size, field,
            arm: (key, roi, kernel, fitStripAxis) => tracker.arm(key, roi, kernel, fitStripAxis),
            disarm: key => tracker.disarm(key),
            feed: (key, maxGapUs) => {
              const immId = nodeId.win("multi-fovea", ...key.split("/"), "imm");
              const imm = Tracker.createImmPredictor({
                rateHz: IMM_PREDICTION_RATE_HZ, maxGapMs: maxGapUs / 1000, name: immId,
              });
              const port = tracker.trackOut(key);
              const link = port.pipe(imm.measure_in);
              const unwire = drawGraph(immId, {
                services: {
                  [immId]: { kind: "imm", output: MOTION_TRACK },
                  [nodeId.controller()]: { inputs: [{ from: immId, port: `track ${key}`, type: MOTION_TRACK }] },
                },
              });
              const unprobe = registerNativeProbe(() => ({ [immId]: imm.probe() }));
              return {
                source: imm,
                set: ({ live, offset, distanceMm, maxAgeUs, maxSpeedRadS }) => imm.setParams({
                  frame: live ? pinhole : null, offset, distanceMm: distanceMm ?? Infinity, maxAgeMs: maxAgeUs / 1000,
                  maxSpeedRadS,
                }),
                release: () => {
                  unprobe();
                  unwire();
                  link.release();
                  port.release();
                  imm.release();
                },
              };
            },
            toAngle: point => t.undistort!.angular([point], false)[0],
          },
          V2A: t.conv.V2A,
          autoReorder: () => s.state.auto_reorder !== false,
          tourJumps: () => tourJumps(s.state.tour_jump_ms, s.state.tour_quality),
          baselineMm,
          busy,
          async acquirePreviews() {
            graph.apply(multiFoveaGraph(t, true));
            const rawFoveaPreview: Partial<Record<Eye, RawFoveaPreview>> = {};
            for (const eye of EYES) {
              const packed = packedView(t, eye);
              if (packed) rawFoveaPreview[eye] = {
                pipeId: packed.id, width: packed.width, height: packed.height,
              };
            }
            s.telemetry({ rawFoveaPreview, foveaBlackPct: { L: blackLevelPct(t.leases.L.camera), R: blackLevelPct(t.leases.R.camera) } });
          },
          releasePreviews,
          roster: snapshot => recording?.roster(snapshot),
          visitNamed: (visitId, target) => recording?.nameVisit(visitId, target),
          publish: status => {
            const strips = (status.phase === "starting" || status.phase === "running") &&
              status.targets.some(t => t.enabled && t.program.kind === "strip" && t.location.kind === "track");
            if (controls.trackStrips(strips)) s.telemetry({ wideControls: controls.snapshot() });
            if (status.phase === "stopping" && recording?.active)
              recording.stop().catch(error => report("multi-fovea", `Could not finish recording (${String(error)})`));
            s.telemetry({ rolling: status });
          },
        });
        recording = recorder();
        recording.roster(rolling.rosterSnapshot());
        scope.defer(async () => {
          await guardedAsync("multi-fovea", () => recording?.stop());
          recording = undefined;
          await rolling?.dispose();
          rolling = null;
        });
      }

      if (tracker) subscribeTracker(tracker, scope);
      if (!rolling) report("multi-fovea", unavailable.reason, "warning");
      ready = true;
      scope.defer(() => { ready = false; });
      s.telemetry({ ready });
      monitor.done("controller");
      monitor.complete(); // spin-up finished — clear the overlay
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        trackingFailure = null;
        preferences.flush();
        s.resetTelemetry(["ready", "perf", "rolling", "rollingRegion", "wideControls", "foveaGains", "rawFoveaPreview", "foveaBlackPct", "size"]);
      },
      commands: {
        mirrorPaths: () => rolling?.mirrorPaths((_, angles) => triple?.undistort?.position(angles, false) ?? [])
          ?? { L: [], R: [] },
        mirrorScope: () => rolling?.mirrorScope() ?? null,
        setWideControl: ({ key, value }) => {
          const result = wideControls?.set(key, value) ?? { ok: false, reason: "Wide camera is unavailable" } as const;
          if (!result.ok) report("multi-fovea/wide", result.reason);
          const snapshot = wideControls?.snapshot();
          if (snapshot) s.telemetry({ wideControls: snapshot });
          return result;
        },
        startRolling: ({ targets }, ctx) => {
          if (trackingFailure) return { ok: false, reason: trackingFailure };
          return ready && rolling ? rolling.start(targets, ctx?.signal) : unavailable;
        },
        observeGain: input => rolling?.observeGain(input) ?? unavailable,
        observeStereo: input => rolling?.observeStereo(input) ?? unavailable,
        observeFixedStripAxis: input => rolling?.observeFixedStripAxis(input) ?? unavailable,
        updateRolling: input => rolling?.update(input.targets) ?? unavailable,
        steerRolling: input => rolling?.steer(input) ?? unavailable,
        reseedRolling: input => rolling?.reseed(input.id) ?? unavailable,
        stopRolling: () => rolling?.stop() ?? unavailable,
        async startRecording({ path }) {
          if (!ready || rolling?.phase !== "running" || !recording) return false;
          return recording.start(path);
        },
        async stopRecording() {
          await recording?.stop();
        },
      },
      moves: ["startRolling", "updateRolling"],
      expose(_state, { ready, rolling }) {
        const { available, phase } = rolling;
        return {
          startRolling: !ready || !available ? "the app is not ready" : phase === "idle" ? null : `tour ${phase}`,
          updateRolling: phase === "running" ? null : `tour ${phase}`,
          stopRolling: null,
        };
      },
      watch: {
        tour_jump_ms: () => rolling?.retune(),
        tour_quality: () => rolling?.retune(),
      },
      busy,
    };
  });
}

/** The pedestal all four Bayer channels share, or 0 when the camera does not state one. */
function blackLevelPct(camera: Camera): number {
  try {
    if (camera.model !== "Blackfly S BFS-U3-16S2C" || !camera.black_level_available ||
        camera.getFeature("BlackLevelSelector") !== "All" ||
        (camera.black_level_auto_available && camera.black_level_auto !== "Off")) return 0;
    const black = camera.black_level;
    return Number.isFinite(black) && black >= 0 && black < 100 ? black : 0;
  } catch {
    return 0;
  }
}
