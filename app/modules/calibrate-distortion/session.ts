// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// calibrate-distortion session — projector-alignment/homography validation.
// Three MarkerTrackers; the center's observed angle points both mirrors (one
// motion-node follow per center detection). Per-fovea projection: main
// computes a homography per detection and feeds the native projection pipes.

import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import { acquireTriple, loadMotionCalibration, type CalibratedTriple } from "@orchestrator/calibration";
import { registerGraphWiring } from "@orchestrator/graph-topology";
import { activeController, type Controller } from "@orchestrator/controller";
import { motionNode, type MotionLease } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { report } from "@orchestrator/diagnostics";
import { findHomography } from "core/Vision";
import type { EyePose } from "core/Motion";
import { area, type Point2d } from "core/Geometry";
import { type MarkerTracker } from "@orchestrator/marker-tracker";
import { publishSerials, DisposerBag, releaseLeases } from "@orchestrator/session-resources";
import { detectionViews, retarget } from "@orchestrator/marker-calibration";
import {
  advertiseHomographyUndistortPipe,
  retireUndistortPipe,
  type UndistortPipeSeam,
} from "@orchestrator/undistort-pipe";
import type { PushHomography } from "@orchestrator/homography-feeder";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { PipeBroker } from "@orchestrator/pipe-session";
import { createRawRecording } from "@orchestrator/raw-recording";
import {
  createCaptureHelper,
  rawTripleShot,
  type CaptureHelper,
} from "@orchestrator/capture-helper";
import type { RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import {
  bilinearInterpolate,
  CORNER_OBJ_POINTS,
  relativeToAbsolute,
  transformPoints,
} from "@lib/marker";
import { createTrackerTriple, stopTriple } from "@orchestrator/marker-calibration";
import type { Pos } from "@lib/eyes";
import { calibrateDistortion, type ProjectionView } from "./contract";

type Role = "L" | "C" | "R";
const ORIGIN: Pos = { x: 0, y: 0 };

export default function calibrateDistortionSession(
  broker: PipeBroker,
  rawPipes: RawPipeRegistry,
  undistort: UndistortPipeSeam,
  pushHomography: PushHomography,
  compress?: CompressPipeSeam,
): ServerSession<typeof calibrateDistortion> {
  return defineResourceSession("calibrate-distortion", calibrateDistortion, (s) => {
    let triple: CalibratedTriple | null = null;
    // Capture: degraded raw-stack over the leased triple (no per-shot mirror pose → no wrap).
    let captureHelper: CaptureHelper | null = null;
    let captureCenter: { shmName: string; maxBytes: number; channels: number } | null = null;
    let trackers: Record<Role, MarkerTracker> | null = null;
    let lease: MotionLease | null = null;
    let calibratedFor: Controller | null = null;
    let disposeCalibration: (() => void) | null = null;
    let calibrated = false;
    let centerAngle: Point2d | null = null;

    // Recording — the raw L/C/R sensor streams (advert-verbatim).
    const recording = createRawRecording({
      id: "recorder/calibrate-distortion",
      broker,
      rawPipes,
      compress,
      streams: () =>
        triple
          ? {
              "left-fovea": triple.leases.L.camera,
              center: triple.leases.C.camera,
              "right-fovea": triple.leases.R.camera,
            }
          : null,
      finished: (foveaPath) =>
        process.parentPort?.postMessage({ type: "recording:finished", path: foveaPath }),
      telemetry: (patch) => s.telemetry(patch),
    });

    function publishDetections(): void {
      if (!trackers) return;
      s.telemetry({ detection: detectionViews(trackers) });
    }

    function onCenterDetection(): void {
      if (!triple?.undistort || !trackers) return;
      const c = trackers.C.centerAbsolute;
      centerAngle = c ? triple.undistort.angular([c], true)[0] : null;
      pushTarget();
      publishDetections();
    }

    /** Point both mirrors along the center marker's angle (origin volts when
     *  lost), once per center detection — the only place `centerAngle` changes.
     *  Angles wait for the triple's motion calibration. */
    function pushTarget(): void {
      void calibrate();
      if (!lease || !calibrated || !motionNode().connected) return;
      try {
        lease.follow("both", centerAngle ? { angles: centerAngle } : { volts: ORIGIN });
      } catch (error) {
        report("calibrate-distortion", `Mirror target refused: ${(error as Error)?.message ?? error}`, "warning");
      }
      const pose = lease.poseAt(hostNowNs());
      const volts = (eye: EyePose | null) => eye?.mirror?.volts ?? eye?.volts ?? ORIGIN;
      s.telemetry({ mirror: pose ? { left: volts(pose.left), right: volts(pose.right) } : null });
    }

    async function calibrate(): Promise<void> {
      const controller = activeController();
      const t = triple;
      if (!lease || !t || !controller || calibratedFor === controller) return;
      disposeCalibration?.();
      disposeCalibration = null;
      calibratedFor = controller;
      try {
        const loaded = await loadMotionCalibration(t, controller, () => {
          if (calibratedFor === controller) calibratedFor = null;
        });
        if (calibratedFor !== controller || !lease || triple !== t) return loaded.dispose();
        disposeCalibration = loaded.dispose;
        lease.setCalibration(loaded.calibration);
        calibrated = true;
        pushTarget();
      } catch (error) {
        report("calibrate-distortion", `Mirror calibration unavailable: ${(error as Error)?.message ?? error}`);
      }
    }

    // Resource-scoped activation: cleanups drain LIFO on idle; leases release LAST.
    async function activateSession(scope: ResourceScope): Promise<void> {
      // The progress monitor freezes at the step an early-return died on.
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "trackers", label: "Starting trackers" },
        { id: "projection", label: "Starting projection pipes" },
        { id: "controller", label: "Wiring controller" },
      ]);
      monitor.start("lease");
      const t = await scope.use(() => acquireTriple(s, scope.signal), releaseLeases);
      if (!t) return; // frozen at "Leasing cameras" (contention/fail)
      monitor.done("lease");
      triple = t;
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
      scope.defer(async () => void (await recording.stop())); // finalize before leases release (LIFO)
      scope.defer(() => {
        triple = null;
      });
      monitor.start("trackers");
      trackers = createTrackerTriple(
        { L: t.leases.L.camera, C: t.leases.C.camera, R: t.leases.R.camera },
        s.state.targetId,
        { internal: true },
      );
      scope.defer(() => {
        trackers = stopTriple(trackers);
      });
      monitor.done("trackers");

      monitor.start("projection");
      const projectionPipe = (role: "L" | "R"): string => {
        const id = advertiseHomographyUndistortPipe(undistort, t.leases[role].camera, {
          ringCapacity: 2,
          transparentBorder: true,
        });
        scope.defer(() => retireUndistortPipe(undistort, id));
        return id;
      };
      const projectionPipes = { L: projectionPipe("L"), R: projectionPipe("R") };
      monitor.done("projection");

      let projection: Record<"L" | "R", ProjectionView> = { L: null, R: null };
      const projBusy = { L: false, R: false };

      async function computeProjection(role: "L" | "R"): Promise<void> {
        if (scope.cancelled || !trackers || projBusy[role]) return;
        const target = trackers[role].target;
        const c = trackers[role].centerAbsolute;
        if (!target || !c || !centerAngle) return;
        projBusy[role] = true;
        try {
          const scale = Math.sqrt(area(target));
          const dst_corners = relativeToAbsolute(
            transformPoints(CORNER_OBJ_POINTS, centerAngle, 1000),
            c,
            scale,
          );
          const dst_img_pts = bilinearInterpolate(dst_corners, target.obj_pts);
          const H = await findHomography(target.img_pts, dst_img_pts);
          if (scope.cancelled || H.length !== 9) return;
          // All fits share one timestamp so the ring holds the latest fit for
          // every frame, matching the old preview's sample-and-hold behavior.
          if (!pushHomography(projectionPipes[role], 0n, H)) {
            throw new Error("Projection pipe is unavailable");
          }
          projection = { ...projection, [role]: { H: Array.from(H), points: dst_img_pts } };
          s.telemetry({ projection });
        } catch (e) {
          if (!scope.cancelled) console.error(`[calibrate-distortion] projection ${role}:`, e);
        } finally {
          projBusy[role] = false;
        }
      }

      monitor.start("controller");
      // Detection subscriptions — each fovea recomputes+ships its projection on
      // its own detection; the center recomputes both (it moves `centerAngle`).
      const taps = new DisposerBag();
      scope.defer(() => taps.dispose());
      taps.push(
        trackers.L.onDetection(() => {
          publishDetections();
          void computeProjection("L");
        }),
      );
      taps.push(
        trackers.C.onDetection(() => {
          onCenterDetection();
          void computeProjection("L");
          void computeProjection("R");
        }),
      );
      taps.push(
        trackers.R.onDetection(() => {
          publishDetections();
          void computeProjection("R");
        }),
      );
      publishSerials(t.leases, taps, s);
      // Publish the triple's config path so the renderer opens the per-triple doc
      // for live marker spacing.
      s.setState("configPath", t.configPath);
      scope.defer(() => s.setState("configPath", []));

      // Park at origin until the first center detection retargets the mirrors.
      lease = motionNode().acquire("calibrate-distortion", { from: nodeId.detect(t.leases.C.camera.serial) });
      scope.defer(async () => {
        disposeCalibration?.();
        disposeCalibration = null;
        calibratedFor = null;
        calibrated = false;
        const held = lease;
        lease = null;
        await held?.release();
      });
      void calibrate();

      // --- capture -----------------------------------------------------------
      // Persistent capture-center pipe (C convert; one-shot read), then the idle node.
      const capCenterId = nodeId.convert(t.leases.C.camera.serial);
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
        id: nodeId.win("calibrate-distortion", "capture"),
        broker,
        rawPipes,
        graphInputs: {
          left: `camera/${t.leases.L.camera.serial}/raw`,
          right: `camera/${t.leases.R.camera.serial}/raw`,
          center: capCenterId,
        },
        cameras: () =>
          triple ? { left: triple.leases.L.camera, right: triple.leases.R.camera } : null,
        centerPipe: () => captureCenter,
        snapshot: (reset, indexed) =>
          triple
            ? rawTripleShot({
                reset,
                indexed,
                stackCount: 5,
                note: "calibrate-distortion: raw stacks, no per-shot mirror pose (no wrap)",
              })
            : null,
        recordingActive: () => recording.active,
        telemetry: (patch) => s.telemetry(patch),
      });
      captureHelper.build();
      // Drain an in-flight shot + stop the node while the center pipe + cameras
      // are still live (before leases release).
      scope.defer(async () => {
        await captureHelper?.activeCapture;
        await captureHelper?.stop();
        captureHelper = null;
      });

      monitor.done("controller");
      s.telemetry({ ready: true });
      monitor.complete(); // spin-up finished — clear the overlay
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        centerAngle = null;
        s.resetTelemetry(["ready", "detection", "projection", "mirror"]);
      },
      commands: {
        async setTargetId({ role, id }) {
          s.setState("targetId", { ...s.state.targetId, [role]: id });
          retarget(trackers, role, id);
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
          if (captureHelper?.capturing) return false; // exclusivity

          return recording.start(path);
        },
        async stopRecording() {
          await recording.stop();
        },
      },
      busy() {
        if (captureHelper?.capturing) return "capture in progress";
        if (recording.active) return "recording in progress";
        return null;
      },
    };
  });
}
