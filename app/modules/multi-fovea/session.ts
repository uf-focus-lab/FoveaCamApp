// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { guarded, guardedAsync, report } from "@orchestrator/diagnostics";
import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import { acquireTriple, loadIntrinsic, type CalibratedTriple } from "@orchestrator/calibration";
import { activeController } from "@orchestrator/controller";
import { motionNode } from "@orchestrator/motion-node";
import { openMotionLease } from "@orchestrator/motion-session";
import { publishSerials, releaseLeases } from "@orchestrator/session-resources";
import { watchStreamFaults } from "@orchestrator/stream-faults";
import {
  advertiseUndistortPipe,
  retireUndistortPipe,
  type UndistortPipeSeam,
} from "@orchestrator/undistort-pipe";
import { registerNativeProbe } from "@orchestrator/native-probes";
import { registerGraphWiring } from "@orchestrator/graph-topology";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { NO_RING, type PipeBroker } from "@orchestrator/pipe-session";
import type { WorkloadSnapshot } from "@lib/orchestrator/stats";
import { raw12pPipeSpec, type RawPipeAcquisition, type RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import { matToArray } from "@lib/mat";
import { resolveBaseline } from "@lib/calibration-data";
import { cameraConfigPath } from "@orchestrator/camera";
import { read, subscribe, update } from "@orchestrator/store-hub";
import { normalizeJumpMs, normalizeQuality, TOUR_PREFERENCES, tourJumps } from "./planner/jumps";
import { persistState } from "@orchestrator/persist-keys";
import { multiFovea, type RawFoveaPreview } from "./contract";
import { createMultiFoveaRecording, type RecordingCamera } from "./recording";
import { RollingSession } from "./planner/live";
import { steeringField } from "./planner/field";
import { foveaGains } from "./planner/gains";
import { verticalScanFov } from "@modules/mirror-link/amplitude";
import { foveaFootprintOnWide } from "@lib/vergence/display-geometry";
import { WideCameraControls } from "./wide-controls";
import { stereoProjection } from "./planner/vergence";
import * as Tracker from "core/Tracker";
import { Protocol } from "core/Controller";
import { RollingStats } from "@lib/util/rolling";

const CALIBRATION_WAIT_MS = 5000;
/** Only `motion_out` is consumed; predictions run at the slowest rate. */
const IMM_PREDICTION_RATE_HZ = 60;
const MOTION_TRACK = { kind: "analysis", schema: "motion" } as const;

export interface MultiFoveaSessionSeams {
  rawPipes: RawPipeRegistry;
  compress?: CompressPipeSeam;
  finished?: (foveaPath: string) => void;
}

type TrackIterator = ReturnType<Tracker.MultiKcfTracker[typeof Symbol.asyncIterator]>;

export default function multiFoveaSession(
  broker: PipeBroker,
  undistortSeam: UndistortPipeSeam,
  seams: MultiFoveaSessionSeams,
): ServerSession<typeof multiFovea> {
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
        targetOf: record => rolling?.targetOf(record) ?? null,
        cameras: () => {
          if (!triple) return null;
          const cam = (role: "L" | "C" | "R"): RecordingCamera => ({
            source: triple!.leases[role].camera,
            camera: triple!.leases[role].camera,
          });
          return { L: cam("L"), C: cam("C"), R: cam("R") };
        },
        wideCamera: wideCameraMeta,
        rawPipes: seams.rawPipes,
        connect: (pipeId) => {
          const handle = broker.connect(pipeId, NO_RING);
          return {
            shmName: handle.shmName,
            spec: handle.spec,
            release: () => void broker.disconnect(pipeId, undefined, NO_RING),
          };
        },
        compress: seams.compress,
        compressStreams: () => ({ ...s.state.record_compress }),
        finished: seams.finished ?? (() => {}),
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
      const t = await scope.use(() => acquireTriple(s, scope.signal), releaseLeases);
      if (!t) return; // frozen at "Leasing cameras" — honest (contention/fail)
      monitor.done("lease");
      triple = t;
      const serialC = t.leases.C.camera.serial;
      const controls = new WideCameraControls(t.leases.C.camera);
      wideControls = controls;
      const publishControls = () => s.telemetry({ wideControls: controls.snapshot() });
      publishControls();
      scope.defer(() => {
        controls.restore();
        wideControls = null;
      });
      scope.defer(subscribe(cameraConfigPath(t.leases.C.camera), publishControls));
      // DISPLAY-ONLY: label the leased triple by role (L/C/R) in the profiler.
      scope.defer(
        registerGraphWiring({
          roles: {
            [t.leases.L.camera.serial]: "L",
            [t.leases.C.camera.serial]: "C",
            [t.leases.R.camera.serial]: "R",
          },
          nodes: [],
          edges: [],
        }),
      );
      scope.defer(() => {
        triple = null;
      });
      // Advertise the center `undistort:<serial>` pipe (renderer binds the wide view).
      monitor.start("calibration");
      if (t.undistort) {
        const undistortC = advertiseUndistortPipe(
          undistortSeam,
          t.leases.C.camera,
          t.undistort.calibration,
        );
        s.setState("undistortPipe", undistortC);
        scope.defer(() => {
          retireUndistortPipe(undistortSeam, undistortC);
          s.setState("undistortPipe", null);
        });
      }

      monitor.done("calibration");

      const size = {
        width: t.leases.C.camera.getFeatureInt("Width"),
        height: t.leases.C.camera.getFeatureInt("Height"),
      };
      s.telemetry({ size });
      publishSerials(t.leases, scope, s);
      watchStreamFaults("multi-fovea", t.leases, scope, streamFaults => s.telemetry({ streamFaults }));

      monitor.start("trackers");
      const name = nodeId.kcfMulti(serialC);
      const tracker = t.undistort
        ? Tracker.createMultiTracker(t.leases.C.camera, { cal: t.undistort.calibration, name })
        : null;
      if (tracker) {
        scope.defer(() => { tracker.release(); });
        scope.defer(registerNativeProbe((): Record<string, WorkloadSnapshot> => ({
          [name]: multiWorkload(tracker.probe()),
        })));
      }
      monitor.done("trackers");

      monitor.start("controller");
      if (t.undistort && tracker) {
        const zoom = (eye: "L" | "R") => t.zoomOverride ?? t.magnification?.[eye];
        const footprint = (eye: "L" | "R") => {
          const camera = t.leases[eye].camera;
          return foveaFootprintOnWide({
            width: camera.getFeatureInt("Width"), height: camera.getFeatureInt("Height"),
          }, zoom(eye) ?? 1);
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
        const previewRefs: string[] = [];
        const rawRefs: RawPipeAcquisition[] = [];
        let rawFoveaPreview: Partial<Record<"L" | "R", RawFoveaPreview>> | null = null;
        const releasePreviews = () => {
          for (const pipeId of previewRefs.splice(0)) broker.disconnect(pipeId, undefined, NO_RING);
          for (const raw of rawRefs.splice(0)) raw.release();
          rawFoveaPreview = null;
          s.telemetry({ rawFoveaPreview });
        };
        scope.defer(releasePreviews);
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
              const unwire = registerGraphWiring({
                nodes: [{ id: immId, kind: "imm", owner: "win/multi-fovea", output: MOTION_TRACK, transport: "native" }],
                edges: [{ from: immId, to: nodeId.controller(), port: `track ${key}`, type: MOTION_TRACK }],
              });
              const unprobe = registerNativeProbe(() => ({ [immId]: multiWorkload(imm.probe()) }));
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
            rawFoveaPreview = {};
            // Keep acquisition running even if the renderer drops its previews.
            for (const eye of ["L", "R"] as const) {
              const { camera } = t.leases[eye];
              let pipeId = nodeId.convert(camera.serial);
              if (camera.pixel_format === "BayerRG12p") {
                const spec = raw12pPipeSpec(camera);
                if (spec.width >= 4 && spec.width % 2 === 0 && spec.height >= 4) {
                  const raw = seams.rawPipes.acquire({ kind: "raw12p", camera, pipeId: spec.id, spec });
                  rawRefs.push(raw);
                  pipeId = raw.pipeId;
                  let blackLevelPct = 0;
                  try {
                    if (camera.model === "Blackfly S BFS-U3-16S2C" && camera.black_level_available &&
                        camera.getFeature("BlackLevelSelector") === "All" &&
                        (!camera.black_level_auto_available || camera.black_level_auto === "Off")) {
                      const black = camera.black_level;
                      if (Number.isFinite(black) && black >= 0 && black < 100) blackLevelPct = black;
                    }
                  } catch { /* The optional common pedestal could not be read. */ }
                  rawFoveaPreview = { ...rawFoveaPreview, [eye]: {
                    pipeId, width: spec.width, height: spec.height, blackLevelPct,
                  } };
                }
              }
              broker.connect(pipeId, NO_RING);
              previewRefs.push(pipeId);
            }
            s.telemetry({ rawFoveaPreview });
          },
          releasePreviews,
          roster: snapshot => recording?.roster(snapshot),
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
        s.resetTelemetry(["ready", "perf", "rolling", "rollingRegion", "wideControls", "foveaGains", "rawFoveaPreview", "size"]);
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

/** Adapt the native meter to the `WorkloadSnapshot` shape (one thread, N targets). */
function multiWorkload(m: Tracker.TrackerMeter): WorkloadSnapshot {
  const t = Date.now();
  return {
    name: m.name,
    window: { startedAt: t - m.uptimeMs, snapshotAt: t, uptimeMs: m.uptimeMs },
    utilization: m.utilization,
    busyMs: m.busyMs,
    inputs: m.inputs,
    outputs: m.outputs,
    drops: { total: m.dropTotal, ratePerSec: 0, byReason: {} },
  };
}
