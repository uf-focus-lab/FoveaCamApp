// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// calibrate-extrinsic session — a 3-step wizard (CAL capture → FIN
// review/regression-fit → PRV interactive test) building the per-fovea extrinsic
// dataset. Behavior spec: docs/spec/application/calibrate-extrinsic.md.

import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import { matchTriple, retryUntil, type CameraLease } from "@orchestrator/registry";
import {
  fitExtrinsicRegression,
  loadIntrinsic,
  tripleConfigPath,
} from "@orchestrator/calibration";
import { identityCalibration } from "@lib/motion-calibration";
import { modelledVolts, motionNode, type MotionLease } from "@orchestrator/motion-node";
import { followWithRefusals } from "@orchestrator/motion-session";
import { hostNowNs } from "@orchestrator/time-align";
import { report } from "@orchestrator/diagnostics";
import { startServo, type MarkerTracker, type Servo } from "@orchestrator/marker-tracker";
import { applyPidOverride } from "@orchestrator/pid-node";
import { publishSerials, DisposerBag, releaseLeases } from "@orchestrator/session-resources";
import {
  bindDetections,
  createTrackerTriple,
  detectionViews,
  retarget,
  stopTriple,
} from "@orchestrator/marker-calibration";
import { read, write } from "@orchestrator/store-hub";
import { activeController, type Controller } from "@orchestrator/controller";
import { saveToController } from "@orchestrator/controller-calibration";
import type { RigInputs } from "@lib/controller-calibration";
import { registerGraphWiring } from "@orchestrator/graph-topology";
import { registerNativeProbe } from "@orchestrator/native-probes";
import type { WorkloadSnapshot } from "@lib/orchestrator/stats";
import type { PipeBroker } from "@orchestrator/pipe-session";
import { createRawRecording } from "@orchestrator/raw-recording";
import {
  createCaptureHelper,
  rawTripleShot,
  type CaptureHelper,
} from "@orchestrator/capture-helper";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import { getCameraKey } from "@lib/camera-config";
import {
  EXTRINSIC_STORE,
  addAssociation,
  extrinsicInner,
  makeRecord,
  recordId,
  type CalibrationRecord,
} from "@lib/calibration-records";
import { type Undistort } from "core/Vision";
import type { Pose } from "core/Motion";
import type { Point2d } from "core/Geometry";
import type { Pos } from "@lib/eyes";
import { calibrateExtrinsic, type ExtrinsicRecord } from "./contract";
import { ConnectorError } from "@lib/connector/types";
import { until } from "@orchestrator/until";
import { createPlatformSequence } from "./platform-sequence";
import { computeFinStats, createDataSet, MIN_FIT_SAMPLES } from "./dataset";

type Role = "L" | "C" | "R";
const ORIGIN: Pos = { x: 0, y: 0 };
/** Marker offset from the eye's image centre, as a fraction of the image, that counts as centred. */
const CENTRED_OFFSET = 0.01;
/** How long both markers stay centred before a platform move counts as settled. */
const CENTRED_MS = 150;
const SETTLE_TIMEOUT_MS = 5_000;
const SCRATCH_PATH = ["tmp", "calibrate-extrinsic"];

type Fit = Awaited<ReturnType<typeof fitExtrinsicRegression>>;
type TripleConfig = RigInputs & { drift_l?: Point2d; drift_r?: Point2d };

/** Persist one eye's finalized dataset as a content-hashed record bound to this
 *  camera + triple; identical datasets just gain the association (spec §persistence). */
async function saveExtrinsicRecord(
  role: "L" | "R",
  camera: Pick<import("core/Aravis").Camera, "vendor" | "model" | "serial">,
  dataset: import("@lib/camera-config").ExtrinsicDataset,
  tripleHash: string,
): Promise<string> {
  const cameraKey = getCameraKey(camera);
  const inner = extrinsicInner(dataset);
  const id = await recordId(inner);
  const existing = await read<CalibrationRecord | null>([EXTRINSIC_STORE, id], null);
  const assoc = { cameraKey, tripleHash, role };
  const record =
    existing && existing.inner
      ? addAssociation(existing, assoc)
      : await makeRecord(inner, {
          created: new Date().toISOString(),
          associations: [assoc],
        });
  await write([EXTRINSIC_STORE, id], record);
  return id;
}

// Config store path for the app-wide marker geometry (mirrors `useAppConfig`'s
// `Store.open("config")`; read here through the orchestrator store-hub — NOT
// `@lib/config`, which pulls Vue into this Vue-free session).
const CONFIG_PATH = ["config"];
type MarkerConfig = { cal_marker_size_mm?: number; cal_marker_ratio?: number };

export default function calibrateExtrinsicSession(
  broker: PipeBroker,
  rawPipes: RawPipeRegistry,
  compress?: CompressPipeSeam,
): ServerSession<typeof calibrateExtrinsic> {
  return defineResourceSession("calibrate-extrinsic", calibrateExtrinsic, (s) => {
    let leases: Record<Role, CameraLease> | null = null;
    // Capture: DEGRADED raw-stack (no undistort — this tool produces it; spec §capture).
    let captureHelper: CaptureHelper | null = null;
    let captureCenter: { shmName: string; maxBytes: number; channels: number } | null = null;
    let undistort: Undistort | null = null;

    // Recording — the raw L/C/R sensor streams (spec §capture).
    const recording = createRawRecording({
      connectors: () => s.connectors,
      id: "recorder/calibrate-extrinsic",
      broker,
      rawPipes,
      compress,
      streams: () =>
        leases
          ? {
              "left-fovea": leases.L.camera,
              center: leases.C.camera,
              "right-fovea": leases.R.camera,
            }
          : null,
      finished: (foveaPath) =>
        process.parentPort?.postMessage({ type: "recording:finished", path: foveaPath }),
      telemetry: (patch) => s.telemetry(patch),
    });
    let trackers: Record<Role, MarkerTracker> | null = null;
    let servo: Servo | null = null;
    let motion: MotionLease | null = null;
    let calibratedFor: Controller | null = null;
    let previewVolt: { l: Pos; r: Pos } = { l: ORIGIN, r: ORIGIN };
    let records: ExtrinsicRecord[] = [];
    /** Both eyes fitted from exactly `records`; cleared when the records change. */
    let fit: { records: ExtrinsicRecord[]; L: Fit; R: Fit } | null = null;

    // Per-role wall-clock stamp of the last PUBLISHED detection: a frozen
    // tracker (camera loss) stops stamping, the
    // freshness ticker flips its telemetry false, and capture re-checks the
    // raw age — frozen detections are no longer capturable.
    const DETECTION_STALE_MS = 500;
    const lastDetectionAt: Record<Role, number> = { L: 0, C: 0, R: 0 };
    let lastFresh = { L: false, C: false, R: false };

    function detectionFresh(): Record<Role, boolean> {
      const t = Date.now();
      return {
        L: t - lastDetectionAt.L <= DETECTION_STALE_MS,
        C: t - lastDetectionAt.C <= DETECTION_STALE_MS,
        R: t - lastDetectionAt.R <= DETECTION_STALE_MS,
      };
    }

    function publishDetections(): void {
      if (!trackers) return;
      const views = detectionViews(trackers);
      const t = Date.now();
      for (const role of ["L", "C", "R"] as const)
        if (views[role]) lastDetectionAt[role] = t;
      // Center crosshair feed: the tracked centroid (+ frame
      // size) and its undistort-mapped wide-camera angle for the deg readout.
      const centerAbs = trackers.C.centerAbsolute;
      s.telemetry({
        detection: views,
        center_cursor: centerAbs,
        center_angle:
          centerAbs && undistort ? undistort.angular([centerAbs], true)[0] : null,
      });
    }

    function stopServo(): void {
      servo?.stop();
      servo = null;
    }

    /** Why the markers are not a sample now: every one seen at or after `sinceNs`, both eyes centred. */
    function sampleFault(sinceNs = 0n): ConnectorError | null {
      if (!trackers || !servo) return new ConnectorError("not_ready", "The marker servo runs only in the Calibrate step.");
      const { L, C, R } = trackers;
      const fresh = detectionFresh();
      const missing = (["L", "C", "R"] as const).filter(role => {
        const { target, detectedAtNs } = trackers![role];
        return !target || !fresh[role] || (sinceNs > 0n && (detectedAtNs ?? 0n) < sinceNs);
      });
      if (missing.length) return new ConnectorError("no_marker", `No marker on ${missing.join(", ")}.`);
      const offsets = { L: L.centerRelative!, R: R.centerRelative! };
      const off = (["L", "R"] as const).filter(eye => Math.hypot(offsets[eye].x, offsets[eye].y) > CENTRED_OFFSET);
      if (!off.length) return null;
      const limited = off.filter(eye => servo!.atLimit(eye));
      return limited.length
        ? new ConnectorError("servo_at_limit", `${limited.join(", ")} cannot turn far enough to centre the marker.`)
        : new ConnectorError("not_settled", `The marker is not centred on ${off.join(", ")}.`);
    }

    /** Resolves once the markers, seen after this call, stayed centred; else rejects with why not. */
    async function settle(signal: AbortSignal): Promise<void> {
      const sinceNs = hostNowNs();
      let centredAt: number | null = null;
      let fault: ConnectorError | null = null;
      try {
        await until(() => {
          const now = sampleFault(sinceNs);
          if (now) {
            fault = now;
            centredAt = null;
            return false;
          }
          return Date.now() - (centredAt ??= Date.now()) >= CENTRED_MS;
        }, { timeoutMs: SETTLE_TIMEOUT_MS, waitingFor: "centred markers", signal });
      } catch (error) {
        throw signal.aborted ? error : fault ?? error;
      }
    }

    const sequence = createPlatformSequence({
      connectors: () => s.connectors,
      blocked: () => trackers && servo ? null : "The marker servo runs only in the Calibrate step.",
      settle,
      capture: async () => void (await captureSample()),
      publish: (sequence) => s.telemetry({ sequence }),
    });

    /** Raw volts: the fit does not exist yet. The rig's lag comes with the
     *  controller, so a newly active controller re-applies it. */
    function calibrate(): void {
      const controller = activeController();
      if (!motion || !leases || !controller || calibratedFor === controller) return;
      calibratedFor = controller;
      motion.setCalibration(identityCalibration());
      if (s.state.step === "PRV") follow(previewVolt);
    }

    const refusals = followWithRefusals("calibrate-extrinsic", (refused) => s.telemetry({ refused }));

    function follow(target: { l: Pos; r: Pos }): void {
      if (motion && motionNode().connected) refusals.follow(motion, "both", { volts: [target.l, target.r] });
    }

    function mirrorPose(pose: Pose | null): { left: Pos; right: Pos } | null {
      const left = modelledVolts(pose, "L");
      const right = modelledVolts(pose, "R");
      return left && right ? { left, right } : null;
    }

    /** Switch actuation to match the wizard step (spec §wizard). Called at
     *  activation and on every `step` change — command handlers that change
     *  `step` call it directly since `s.setState` doesn't fire `watch` server-side. */
    function enterStep(step: "CAL" | "FIN" | "PRV"): void {
      stopServo();
      if (step !== "CAL") void sequence.stop("The app left the Calibrate step.");
      if (!trackers || !motion) return;
      if (step === "CAL") {
        servo = startServo(trackers.L, trackers.R, {
          motion,
          owner: "calibrate-extrinsic",
          kp: s.state.servoGain,
          onRefusal: (eye, error) => (error === null ? refusals.accept(eye) : refusals.refuse(eye, error)),
        });
        // Mirror the fresh servo's released override slots into state so a stale
        // engaged echo can't survive a step round-trip (spec §wizard).
        s.setState("pidOverrideL", { engaged: false, value: null });
        s.setState("pidOverrideR", { engaged: false, value: null });
      } else if (step === "PRV") {
        follow(previewVolt); // the drag-computed preview pose (spec §wizard)
      } else {
        motion.halt();
      }
    }

    // Drawer gain retune: the servo's gain is fixed at
    // construction (velocity-form ki — see the contract note), so a LIVE
    // retune restarts it. Debounced (a slider drag writes state per tick, and
    // each restart churns the MCU stream); safe mid-run because startServo
    // re-seeds from the live applied pose — control resumes continuously.
    let servoRetuneTimer: ReturnType<typeof setTimeout> | null = null;
    function retuneServo(): void {
      if (servoRetuneTimer) clearTimeout(servoRetuneTimer);
      servoRetuneTimer = setTimeout(() => {
        servoRetuneTimer = null;
        if (s.state.step !== "CAL" || !servo || !trackers) return;
        // Carry an ENGAGED drag override across the retune restart: the
        // operator may be holding a PosView pin while the gain retunes.
        // enterStep's released reset is only correct for real step round-trips.
        const prevL = servo.override.left?.engaged ? servo.override.left.value : null;
        const prevR = servo.override.right?.engaged ? servo.override.right.value : null;
        enterStep("CAL"); // stop + restart with the current state.servoGain
        if (!servo) return;
        if (prevL !== null && servo.override.left) {
          servo.override.left.engage(prevL);
          s.setState("pidOverrideL", { engaged: true, value: prevL });
        }
        if (prevR !== null && servo.override.right) {
          servo.override.right.engage(prevR);
          s.setState("pidOverrideR", { engaged: true, value: prevR });
        }
      }, 200);
    }

    async function persistRecords(): Promise<void> {
      if (fit) s.telemetry({ finalized: false });
      fit = null;
      await write(SCRATCH_PATH, records);
      s.telemetry({ records, saved: false });
    }

    async function captureSample(): Promise<{ samples: number }> {
      const fault = sampleFault();
      if (fault) throw fault;
      const { L, C, R } = trackers!;
      // TOCTOU: SNAPSHOT every tracker-derived value BEFORE any await —
      // the store read below yields, and the trackers keep ticking, so a
      // mid-await retarget/loss would mix two frames into one record.
      const targetL = L.target;
      const targetC = C.target;
      const targetR = R.target;
      const centerAbsolute = C.centerAbsolute;
      const otherTargets = [...C.otherTargets];
      const targetIds = { ...s.state.targetId };
      if (!undistort || !targetL || !targetC || !targetR || !centerAbsolute)
        throw new ConnectorError("no_marker", "The markers were lost.");
      // Pair the recorded image with the modelled mirror pose at the
      // middle of the detection frame's exposure, falling back to the
      // pose now when the motion thread has no pose for it.
      const live = mirrorPose(motionNode().poseAt(hostNowNs()));
      if (!live) throw new ConnectorError("no_pose", "The mirrors report no pose.");
      const alignedVolt = (frameTs: bigint | null, side: "left" | "right"): Pos => {
        const at = frameTs === null ? null : mirrorPose(motionNode().poseAt(frameTs));
        return (at ?? live)[side];
      };
      const voltageL = alignedVolt(L.detectedAtNs, "left");
      const voltageR = alignedVolt(R.detectedAtNs, "right");
      const angle = undistort.angular([centerAbsolute], true)[0];
      // The wide camera's view of the side markers (spec §capture-measurements),
      // matched by per-eye target id; absent → center fallback.
      const sideQuad = (id: number): Point2d[] | undefined => {
        const d = otherTargets.find((o) => o.id === id);
        return d ? d.slice(0, 4).map((p) => ({ x: p.x, y: p.y })) : undefined;
      };
      const side_pts = {
        L: sideQuad(targetIds.L),
        R: sideQuad(targetIds.R),
      };
      // The independently-adjustable marker sizes at capture.
      const cfg = await read<MarkerConfig>(CONFIG_PATH, {});
      const side_mm = cfg.cal_marker_size_mm ?? 60.0;
      const marker = { side_mm, center_mm: side_mm * (cfg.cal_marker_ratio ?? 1.0) };
      records = [
        ...records,
        {
          L: { img_pts: targetL.img_pts, obj_pts: targetL.obj_pts, voltage: voltageL },
          C: { img_pts: targetC.img_pts, obj_pts: targetC.obj_pts, angle, side_pts, marker },
          R: { img_pts: targetR.img_pts, obj_pts: targetR.obj_pts, voltage: voltageR },
        },
      ];
      await persistRecords();
      return { samples: records.length };
    }

    // Resource-scoped activation (spec §teardown): two-stage acquire releases
    // immediately on either failure; the lease is scope-owned only once both
    // succeed. The progress monitor freezes at the step an early-return died on.
    async function activateSession(scope: ResourceScope): Promise<void> {
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "intrinsic", label: "Loading center intrinsics" },
        { id: "records", label: "Loading records" },
        { id: "actuation", label: "Leasing mirrors" },
        { id: "trackers", label: "Starting trackers" },
      ]);
      monitor.start("lease");
      const matched = await retryUntil(matchTriple, { signal: scope.signal });
      if (scope.cancelled) {
        if (matched) releaseLeases(matched);
        return;
      }
      if (!matched) {
        s.telemetry({ ready: false });
        s.fail("Cameras unavailable — held by another app or not connected");
        return; // frozen at "Leasing cameras"
      }
      monitor.done("lease");
      monitor.start("intrinsic");
      const { undistort: u } = await loadIntrinsic(matched.C.camera);
      if (scope.cancelled || !u) {
        releaseLeases(matched);
        if (!u) {
          s.telemetry({ ready: false });
          s.fail("Center camera intrinsic calibration unavailable");
        }
        return; // frozen at "Loading center intrinsics"
      }
      leases = matched;
      undistort = u;
      // Teardown is LIFO: the LEASE release is registered FIRST so it runs
      // LAST — the recording defer below it finalizes while the cameras are
      // still leased.
      scope.defer(() => {
        releaseLeases(leases);
        leases = null;
        undistort = null;
      });
      scope.defer(async () => void (await recording.stop()));
      monitor.done("intrinsic");
      monitor.start("records");
      records = await read<ExtrinsicRecord[]>(SCRATCH_PATH, []);
      if (scope.cancelled) return; // frozen at "Loading records" (scope cancel)
      s.telemetry({ records, saved: false });
      monitor.done("records");

      // Profiler visibility: register the three detector threads' node rows +
      // camera→detect edges + the leased triple's role labels. The trackers
      // default their native meter name to `nodeId.detect(serial)` and expose
      // `probe` (marker-tracker.ts), so the probe registration below keys the
      // live thread stats onto exactly these node rows.
      scope.defer(
        registerGraphWiring({
          roles: {
            [matched.L.camera.serial]: "L",
            [matched.C.camera.serial]: "C",
            [matched.R.camera.serial]: "R",
          },
          nodes: (["L", "C", "R"] as const).map((role) => ({
            id: nodeId.detect(matched[role].camera.serial),
            kind: "detect",
            owner: "win/calibrate-extrinsic",
            output: { kind: "detect" } as const,
            transport: "native" as const,
          })),
          edges: (["L", "C", "R"] as const).map((role) => ({
            from: nodeId.camera(matched[role].camera.serial),
            to: nodeId.detect(matched[role].camera.serial),
            port: "frame",
            type: {
              kind: "frame",
              pixelFormat: "Mono8",
              dtype: "U8",
            } as const,
          })),
        }),
      );

      monitor.start("actuation");
      motion = motionNode().acquire("calibrate-extrinsic");
      scope.defer(async () => {
        const held = motion;
        motion = null;
        calibratedFor = null;
        await held?.release();
      });
      calibrate();
      monitor.done("actuation");

      // LIVE mirror pose telemetry: the PosView record head tracks the modelled
      // mirror pose at a fixed throttle; deduped so an idle mirror publishes
      // nothing. Doubles as the detection-freshness ticker and applies the raw
      // calibration for a newly active controller.
      {
        let lastSent = "";
        const ticker = setInterval(() => {
          calibrate();
          const mirror = motion && motionNode().connected ? mirrorPose(motion.poseAt(hostNowNs())) : null;
          const key = mirror
            ? `${mirror.left.x},${mirror.left.y},${mirror.right.x},${mirror.right.y}`
            : "";
          if (key !== lastSent) {
            lastSent = key;
            s.telemetry({ mirror });
          }
          const fresh = detectionFresh();
          if (
            fresh.L !== lastFresh.L ||
            fresh.C !== lastFresh.C ||
            fresh.R !== lastFresh.R
          ) {
            lastFresh = fresh;
            s.telemetry({ detectionFresh: fresh });
          }
        }, 100);
        scope.defer(() => clearInterval(ticker));
      }

      monitor.start("trackers");
      trackers = createTrackerTriple(
        { L: leases.L.camera, C: leases.C.camera, R: leases.R.camera },
        s.state.targetId,
        { internal: true },
      );
      scope.defer(() => {
        trackers = stopTriple(trackers);
      });
      // Fold the detector threads' native ThreadMeters into perfSnapshot,
      // keyed by the SAME nodeId.detect ids as the graph rows above (the
      // trackers name their meters that way by default) — probe() is null
      // before start/after stop, so a torn-down tracker simply drops out.
      scope.defer(
        registerNativeProbe(() => {
          const out: Record<string, WorkloadSnapshot> = {};
          for (const role of ["L", "C", "R"] as const) {
            const p = trackers?.[role]?.probe;
            if (p) out[nodeId.detect(matched[role].camera.serial)] = p;
          }
          return out;
        }),
      );
      const taps = new DisposerBag();
      bindDetections(trackers, taps, publishDetections);
      // Raw L/C/R previews ride the native `camera:<serial>` pipe (usePipeFrame).
      publishSerials(leases, taps, s);
      // Publish the triple's config path so the renderer opens the per-triple doc
      // for live marker spacing.
      s.setState(
        "configPath",
        await tripleConfigPath(leases.L.camera, leases.C.camera, leases.R.camera),
      );
      scope.defer(() => s.setState("configPath", []));
      scope.defer(() => taps.dispose());
      // Stops the servo before the trackers and the motion lease go.
      scope.defer(() => stopServo());
      scope.defer(() => sequence.stop("The app closed."));
      monitor.done("trackers");

      enterStep(s.state.step);

      // --- capture (DEGRADED — no undistort) ---------------------------------
      const capCenterId = nodeId.convert(leases.C.camera.serial);
      const capCenter = broker.connect(capCenterId);
      scope.defer(() => void broker.disconnect(capCenterId));
      captureCenter = {
        shmName: capCenter.shmName,
        maxBytes: capCenter.spec.maxBytes ?? capCenter.spec.bytesPerFrame,
        channels: capCenter.spec.channels,
      };
      scope.defer(() => {
        captureCenter = null;
      });
      captureHelper = createCaptureHelper({
        connectors: () => s.connectors,
        id: nodeId.win("calibrate-extrinsic", "capture"),
        broker,
        rawPipes,
        graphInputs: {
          left: `camera/${leases.L.camera.serial}/raw`,
          right: `camera/${leases.R.camera.serial}/raw`,
          center: capCenterId,
        },
        cameras: () =>
          leases ? { left: leases.L.camera, right: leases.R.camera } : null,
        centerPipe: () => captureCenter,
        snapshot: (reset, indexed) =>
          leases
            ? rawTripleShot({
                reset,
                indexed,
                stackCount: 5,
                note: "calibrate-extrinsic: no undistort (pre-calibration) — raw stacks, no wrap",
              })
            : null,
        recordingActive: () => recording.active,
        telemetry: (patch) => s.telemetry(patch),
      });
      captureHelper.build();
      scope.defer(async () => {
        await captureHelper?.activeCapture;
        await captureHelper?.stop();
        captureHelper = null;
      });

      s.telemetry({ ready: true });

      // LAST defer = FIRST in the LIFO drain: kill a pending gain retune before
      // anything else — the capture defer awaits mid-drain, and a timer firing
      // in that window would restart the servo on a session being torn down.
      scope.defer(() => {
        if (servoRetuneTimer) clearTimeout(servoRetuneTimer);
        servoRetuneTimer = null;
      });
      monitor.complete(); // spin-up finished — clear the overlay
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        fit = null;
        sequence.reset();
        refusals.reset();
        s.resetTelemetry([
          "ready",
          "detection",
          "detectionFresh",
          "center_cursor",
          "center_angle",
          "mirror",
          "finalized",
          "fin",
          "sequence",
        ]);
      },
      commands: {
        async setTargetId({ role, id }) {
          s.setState("targetId", { ...s.state.targetId, [role]: id });
          retarget(trackers, role, id);
        },
        async pidOverrideL(command) {
          if (!servo?.override.left) return;
          s.setState("pidOverrideL", applyPidOverride(servo.override.left, command));
        },
        async pidOverrideR(command) {
          if (!servo?.override.right) return;
          s.setState("pidOverrideR", applyPidOverride(servo.override.right, command));
        },
        async capture() {
          return captureSample();
        },
        async findLimits(options, ctx) {
          return sequence.findLimits(options, ctx);
        },
        async runZigzag(options, ctx) {
          return sequence.runZigzag(options, ctx);
        },
        async stopSequence() {
          await sequence.stop();
        },
        async removeRecord({ index }) {
          records = records.filter((_, i) => i !== index);
          await persistRecords();
        },
        async clearRecords() {
          records = [];
          await persistRecords();
        },
        async finalize() {
          s.setState("step", "FIN");
          fit = null;
          s.telemetry({ finalized: false, fin: null });
          enterStep("FIN");
          // Below the fit threshold the SVD returns a silently-plausible
          // minimum-norm solution — hard-gate the fit (the FIN UI shows the
          // count against the minimum) instead of persisting junk.
          if (records.length < MIN_FIT_SAMPLES) {
            s.telemetry({
              fin: computeFinStats(records, { L: null, R: null }),
            });
            return;
          }
          const fitted = records;
          const [l, r] = await Promise.all([
            fitExtrinsicRegression(createDataSet(fitted, "L")).catch(() => null),
            fitExtrinsicRegression(createDataSet(fitted, "R")).catch(() => null),
          ]);
          if (fitted !== records) return;
          fit = l && r ? { records: fitted, L: l, R: r } : null;
          s.telemetry({
            finalized: !!fit,
            // Per-record volt-space residuals of the fit that was just produced.
            fin: computeFinStats(fitted, { L: l ? l.A2V : null, R: r ? r.A2V : null }),
          });
        },
        async setStep({ step }) {
          if (step === "PRV" && !fit) return;
          // FIN is a review of CAPTURED records — a `?step=FIN` URL seed with
          // nothing captured lands on an empty review with a live Confirm
          // button; bounce back to CAL instead.
          if (step === "FIN" && records.length === 0) return;
          s.setState("step", step);
          enterStep(step);
        },
        async setPreviewTarget({ p }) {
          if (!undistort || !fit) return;
          const [angle] = undistort.angular([p], true);
          // angle → volt (A2V), NOT the reverse (spec §capture-measurements).
          const l = fit.L.A2V.predict(angle);
          const r = fit.R.A2V.predict(angle);
          previewVolt = { l, r };
          if (s.state.step === "PRV") follow(previewVolt);
          // Round-trip each volt back through V2A → angle → pixel for the overlay.
          const cursor_l = undistort.position([fit.L.V2A.predict(l)], true)[0];
          const cursor_r = undistort.position([fit.R.V2A.predict(r)], true)[0];
          s.telemetry({ preview: { pos: { L: l, R: r }, cursor_l, cursor_r } });
        },
        async confirm() {
          // Never persist an unfitted / empty dataset — an empty latest record
          // would SHADOW older good ones at resolve time.
          const saving = fit;
          const held = leases;
          if (!held || !saving) return;
          // Persist each eye's dataset as a content-hashed record (spec §persistence).
          const configPath = await tripleConfigPath(held.L.camera, held.C.camera, held.R.camera);
          const tripleHash = configPath[1]!;
          const ids = {
            L: await saveExtrinsicRecord("L", held.L.camera, createDataSet(saving.records, "L"), tripleHash),
            R: await saveExtrinsicRecord("R", held.R.camera, createDataSet(saving.records, "R"), tripleHash),
          };
          const config = await read<TripleConfig>(configPath, {});
          try {
            await saveToController([
              ...(["L", "R"] as const).map((role) => ({
                kind: "steering" as const,
                role,
                camera: held[role].camera.serial,
                id: ids[role],
                fit: saving[role],
                drift: role === "L" ? config.drift_l : config.drift_r,
                magnification: saving[role].magnification,
              })),
              { kind: "rig", config },
            ]);
          } catch (error) {
            report("calibrate-extrinsic", `Saved locally; controller copy not written: ${(error as Error)?.message ?? error}`, "warning");
          }
          if (fit === saving) s.telemetry({ saved: true });
        },
        // Capture — forward to the shared helper.
        async quickCapture({ path, preview }) {
          if (!captureHelper) throw new Error("Capture not ready");
          return captureHelper.quickCapture(path, preview);
        },
        async captureShot({ tag }) {
          if (!captureHelper) throw new Error("Capture not ready");
          await captureHelper.captureShot(tag);
        },
        async getCapturePreview({ resource, index }) {
          return captureHelper ? captureHelper.getPreview(resource, index) : null;
        },
        async saveCapture({ path, format }) {
          await captureHelper?.save(path, format);
        },
        async discardCapture() {
          await captureHelper?.discard();
        },
        async startRecording({ path }) {
          if (captureHelper?.capturing) return false; // exclusivity (spec §capture)
          return recording.start(path);
        },
        async stopRecording() {
          await recording.stop();
        },
      },
      watch: {
        step(step) {
          enterStep(step);
        },
        servoGain() {
          retuneServo(); // debounced live restart
        },
      },
      moves: ["findLimits", "runZigzag"],
      expose(state, telemetry) {
        const calibrating = !telemetry.ready ? "the app is not ready" : state.step !== "CAL" ? "the app is not in the Calibrate step" : null;
        const running = telemetry.sequence.phase !== "idle" ? "a calibration sequence is running" : null;
        return {
          capture: calibrating ?? running,
          findLimits: calibrating ?? running,
          runZigzag: calibrating ?? running ?? (telemetry.sequence.box ? null : "run findLimits first"),
          stopSequence: null,
        };
      },
      busy() {
        if (sequence.active) return "calibration sequence in progress";
        if (captureHelper?.capturing) return "capture in progress";
        if (recording.active) return "recording in progress";
        return null;
      },
    };
  });
}
