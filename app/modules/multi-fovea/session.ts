// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { report } from "@orchestrator/diagnostics";
import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import { acquireTriple, loadIntrinsic, watchMirrorDynamics, type CalibratedTriple } from "@orchestrator/calibration";
import { hostNowNs } from "@orchestrator/time-align";
import { activeController, hostNsToMcuUs } from "@orchestrator/controller";
import { publishSerials, releaseLeases } from "@orchestrator/session-resources";
import {
  advertiseUndistortPipe,
  retireUndistortPipe,
  type UndistortPipeSeam,
} from "@orchestrator/undistort-pipe";
import { registerNativeProbe } from "@orchestrator/native-probes";
import { registerGraphWiring } from "@orchestrator/graph-topology";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { PipeBroker } from "@orchestrator/pipe-session";
import type { WorkloadSnapshot } from "@lib/orchestrator/stats";
import { raw12pPipeSpec, type RawPipeAcquisition, type RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import { matToArray } from "@lib/mat";
import { resolveBaseline } from "@lib/calibration-data";
import { cameraConfigPath } from "@orchestrator/camera";
import { read, subscribe, update } from "@orchestrator/store-hub";
import { MAX_EXPOSURE_OFFSET_US, multiFovea, type RawFoveaPreview } from "./contract";
import { createMultiFoveaRecording, type RecordingCamera } from "./recording";
import { VisitJournal } from "./planner/journal";
import { RollingSession } from "./planner/live";
import { mirrorPaths } from "./planner/paths";
import { steeringField } from "./planner/field";
import { calibratedMotion, expectedMirrorTiming } from "./planner/rig";
import { rollingScanDefaults } from "./planner/scan-limit";
import { foveaGains } from "./planner/gains";
import { verticalScanFov } from "@modules/mirror-link/amplitude";
import { foveaFootprintOnWide } from "@lib/vergence/display-geometry";
import { serializedCalibration } from "./planner/metadata";
import { WideCameraControls } from "./wide-controls";
import { stereoProjection } from "./planner/vergence";
import * as Tracker from "core/Tracker";
import { RollingStats } from "@lib/util/rolling";

export interface MultiFoveaSessionSeams {
  rawPipes: RawPipeRegistry;
  compress?: CompressPipeSeam;
  finished?: (foveaPath: string) => void;
}

const preferencesPath = ["multi-fovea"];
type TrackIterator = ReturnType<Tracker.MultiKcfTracker[typeof Symbol.asyncIterator]>;

export default function multiFoveaSession(
  broker: PipeBroker,
  undistortSeam: UndistortPipeSeam,
  seams: MultiFoveaSessionSeams,
): ServerSession<typeof multiFovea> {
  return defineResourceSession("multi-fovea", multiFovea, (s) => {
    let triple: CalibratedTriple | null = null;
    let rolling: RollingSession | null = null;
    let loadedExposureOffset = false;
    const projectPaths = mirrorPaths((_, angles) => triple!.undistort!.position(angles, false));
    let wideControls: WideCameraControls | null = null;
    let ready = false;
    const unavailable = { ok: false, reason: "A calibrated triple and rolling controller are required" } as const;
    let trackingFailure: string | null = null;
    const trackMs = new RollingStats(0.9, 2, "ms");
    let lastTrackEmit = 0;
    let recording: ReturnType<typeof createMultiFoveaRecording> | undefined;
    let journal: VisitJournal | undefined;

    function recordAction<Payload, Result>(action: string, input: Payload, apply: () => Result,
                                          kind = "operator-action"): Result {
      const source = journal?.active ? journal : undefined;
      const startedNs = process.hrtime.bigint();
      try {
        const result = apply();
        source?.event({ kind, action, input, startedNs, result });
        return result;
      } catch (error) {
        source?.event({ kind, action, input, startedNs, error: String(error) });
        throw error;
      }
    }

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

    function recorder(source: VisitJournal) {
      return createMultiFoveaRecording({
        journal: source,
        journalContext: () => ({ wideControls: wideControls?.snapshot() }),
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
          const handle = broker.connect(pipeId);
          return {
            shmName: handle.shmName,
            spec: handle.spec,
            release: () => void broker.disconnect(pipeId),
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
        const controller = activeController();
        const wide = triple?.leases.C.camera.clockCalibration;
        // Calibrated cameras provide wide timestamps in the host clock domain.
        // Keep a bounded holdover across two missed 30 s refresh periods.
        const clockIssue = !controller?.clockCalibrated ? "Controller clock unavailable"
          : !wide || wide.jitterNs >= 1_000_000n ? "Wide camera clock uncalibrated"
          : wide.ageNs > 90_000_000_000n ? "Wide camera clock calibration expired"
          : !batch.deviceTimestamp ? "Wide frame timestamp missing" : null;
        const stamp = !clockIssue && controller && batch.deviceTimestamp
          ? { atUs: Number(hostNsToMcuUs(batch.deviceTimestamp, controller.clockOffsetNs)),
              generatedAtUs: Number(hostNsToMcuUs(hostNowNs(), controller.clockOffsetNs)),
              offsetNs: controller.clockOffsetNs } : null;
        rolling?.onTrackBatch(batch, stamp, clockIssue);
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
      if (!loadedExposureOffset) {
        try {
          const saved = await read<{ exposure_offset_us?: number | null }>(preferencesPath, {});
          const offset = saved.exposure_offset_us;
          if (typeof offset === "number" && Number.isSafeInteger(offset) && Math.abs(offset) <= MAX_EXPOSURE_OFFSET_US)
            s.setState("exposure_offset_us", offset);
          loadedExposureOffset = true;
        } catch (error) {
          report("multi-fovea", `Could not load exposure offset (${String(error)})`, "warning");
        }
      }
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
        const controller = activeController();
        const motion = calibratedMotion(t.conv.A2V, resolveBaseline(t.baselineMm), controller?.trajectoryVoltageLimit,
          expectedMirrorTiming(controller?.serialNumber, t.leases));
        const field = steeringField(size, t.undistort.center, t.undistort.focal,
          { L: footprint("L"), R: footprint("R") }, motion.A2V, motion.voltageLimit);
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
        const L = leftFov.y, R = rightFov.y;
        if (scope.cancelled) return;
        const gains = foveaGains(t.leases);
        const publishScanDefaults = (next: typeof motion) =>
          s.telemetry({ rollingScanDefaults: rollingScanDefaults(field, next, { L, R }) });
        s.telemetry({ rollingRegion: field, foveaGains: gains });
        publishScanDefaults(motion);
        const previewRefs: string[] = [];
        const rawRefs: RawPipeAcquisition[] = [];
        let rawFoveaPreview: Partial<Record<"L" | "R", RawFoveaPreview>> | null = null;
        const releasePreviews = () => {
          for (const pipeId of previewRefs.splice(0)) broker.disconnect(pipeId);
          for (const raw of rawRefs.splice(0)) raw.release();
          rawFoveaPreview = null;
          s.telemetry({ rawFoveaPreview });
        };
        scope.defer(releasePreviews);
        rolling = new RollingSession({
          controller: activeController,
          dynamics: { inputs: t.inputs, watch: (controller, settings, invalidate) => watchMirrorDynamics(t, controller, settings, invalidate) },
          gains,
          stereoProjection: stereoProjection(t),
          leases: t.leases,
          wide: {
            size, field,
            clockReady: () => {
              const clock = t.leases.C.camera.clockCalibration;
              return !!clock && clock.jitterNs < 1_000_000n && clock.ageNs <= 90_000_000_000n;
            },
            arm: (key, roi, kernel, fitStripAxis) => tracker.arm(key, roi, kernel, fitStripAxis),
            disarm: key => tracker.disarm(key),
            toAngle: point => t.undistort!.angular([point], false)[0],
          },
          A2V: t.conv.A2V, V2A: t.conv.V2A,
          autoReorder: () => s.state.auto_reorder !== false,
          exposureOffsetUs: () => s.state.exposure_offset_us,
          baselineMm: motion.baselineMm,
          publishScanDefaults,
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
              broker.connect(pipeId);
              previewRefs.push(pipeId);
            }
            s.telemetry({ rawFoveaPreview });
          },
          releasePreviews,
          recording(metadata) {
            journal = new VisitJournal({ source: "rolling", metadata: {
              ...metadata, rawFoveaPreview, calibration: serializedCalibration(t.inputs), center: t.leases.C.camera.serial,
              wideClock: t.leases.C.camera.clockCalibration,
            } });
            recording = recorder(journal);
            return journal;
          },
          async finishRecording() {
            try { await recording?.stop(); }
            finally {
              recording = undefined;
              journal = undefined;
            }
          },
          publish: status => {
            const strips = (status.phase === "starting" || status.phase === "running") &&
              status.targets.some(t => t.enabled && t.program.kind === "strip" && t.location.kind === "track");
            if (controls.trackStrips(strips)) {
              const snapshot = controls.snapshot();
              s.telemetry({ wideControls: snapshot });
              journal?.event({ kind: "wide-controls", trackingStrips: strips, snapshot });
            }
            s.telemetry({ rolling: status });
          },
        });
        scope.defer(async () => {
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
        s.resetTelemetry(["ready", "perf", "rolling", "rollingRegion", "rollingScanDefaults", "wideControls", "foveaGains", "rawFoveaPreview", "size"]);
      },
      commands: {
        mirrorLoop: () => rolling?.mirrorLoop() ?? null,
        mirrorPaths: () => projectPaths(rolling?.startedVisits ?? []),
        setWideControl: input => recordAction("setWideControl", input, () => {
          const { key, value } = input;
          const result = wideControls?.set(key, value) ?? { ok: false, reason: "Wide camera is unavailable" } as const;
          if (!result.ok) report("multi-fovea/wide", result.reason);
          const snapshot = wideControls?.snapshot();
          if (snapshot) s.telemetry({ wideControls: snapshot });
          if (journal?.active) journal.event({ kind: "wide-controls", key, value, result, snapshot });
          return result;
        }),
        startRolling: ({ targets }) => {
          if (trackingFailure) return { ok: false, reason: trackingFailure };
          return ready && rolling ? rolling.start(targets) : unavailable;
        },
        observeGain: input => recordAction("observeGain", input, () =>
          rolling?.observeGain(input) ?? unavailable, "renderer-observation"),
        observeStereo: input => recordAction("observeStereo", input, () =>
          rolling?.observeStereo(input) ?? unavailable, "renderer-observation"),
        observeFixedStripAxis: input => recordAction("observeFixedStripAxis", input, () =>
          rolling?.observeFixedStripAxis(input) ?? unavailable, "renderer-observation"),
        scanAmplitudeLimit: input => rolling?.scanAmplitudeLimit(input) ?? null,
        updateRolling: input => recordAction("updateRolling", input, () => rolling?.update(input.targets) ?? unavailable),
        setExposureOffset: input => recordAction("setExposureOffset", input, () => {
          const { offsetUs } = input;
          const result = rolling?.setExposureOffset(offsetUs) ?? unavailable;
          if (result.ok) {
            s.setState("exposure_offset_us", offsetUs);
            journal?.event({ kind: "exposure-offset", offsetUs });
            void update(preferencesPath, { exposure_offset_us: offsetUs }).catch(error =>
              report("multi-fovea", `Could not save exposure offset (${String(error)})`, "warning"));
          }
          return result;
        }),
        setOrderMetrics: input => recordAction("setOrderMetrics", input, () =>
          rolling?.setOrderMetrics(input.metrics) ?? unavailable),
        steerRolling: input => recordAction("steerRolling", input, () => rolling?.steer(input) ?? unavailable),
        reseedRolling: input => recordAction("reseedRolling", input, () => rolling?.reseed(input.id) ?? unavailable),
        stopRolling: () => {
          journal?.event({ kind: "operator-action", action: "stopRolling" });
          return rolling?.stop() ?? unavailable;
        },
        async startRecording({ path }) {
          if (!ready || rolling?.phase !== "running" || !recording) return false;
          return recording.start(path);
        },
        async stopRecording() {
          journal?.event({ kind: "operator-action", action: "stopRecording" });
          await recording?.stop();
        },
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
