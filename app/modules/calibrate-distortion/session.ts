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
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, useMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { ownGraph } from "@orchestrator/graph";
import { tripleNodes, undistortNode } from "@orchestrator/graph-nodes";
import { modelledVolts } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { pushHomography } from "core/Aravis";
import { findHomography } from "core/Vision";
import { area, type Point2d } from "core/Geometry";
import { type MarkerTracker } from "@orchestrator/marker-tracker";
import { detectionViews, retarget } from "@orchestrator/marker-calibration";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { captureAndRecord, openTriple } from "@orchestrator/triple-app";
import {
  bilinearInterpolate,
  CORNER_OBJ_POINTS,
  relativeToAbsolute,
  transformPoints,
} from "@lib/marker";
import { createTrackerTriple, stopTriple } from "@orchestrator/marker-calibration";
import type { Eye, Pos } from "@lib/eyes";
import { calibrateDistortion, type ProjectionView } from "./contract";

type Role = "L" | "C" | "R";
const ORIGIN: Pos = { x: 0, y: 0 };

export default function calibrateDistortionSession(): ServerSession<typeof calibrateDistortion> {
  return defineResourceSession("calibrate-distortion", calibrateDistortion, (s) => {
    let triple: CalibratedTriple | null = null;
    let trackers: Record<Role, MarkerTracker> | null = null;
    let motion: MotionSession | null = null;
    let centerAngle: Point2d | null = null;
    const motionStatus = createLeaseStatus("calibrate-distortion", (motion_status) => s.telemetry({ motion_status }));

    const files = captureAndRecord("calibrate-distortion", s,
      "calibrate-distortion: raw stacks, no per-shot mirror pose (no wrap)");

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
      if (!motion?.aimable) return;
      motion.follow("both", centerAngle ? { angles: centerAngle } : { volts: ORIGIN });
      const pose = motion.lease.poseAt(hostNowNs());
      const volts = (eye: Eye) => modelledVolts(pose, eye) ?? ORIGIN;
      s.telemetry({ mirror: pose ? { left: volts("L"), right: volts("R") } : null });
    }

    // Resource-scoped activation: cleanups drain LIFO on idle; leases release LAST.
    async function activateSession(scope: ResourceScope): Promise<void> {
      // The progress monitor freezes at the step an early-return died on.
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "trackers", label: "Starting trackers" },
        { id: "controller", label: "Wiring controller" },
      ]);
      monitor.start("lease");
      const t = await openTriple(scope, s);
      if (!t) return; // frozen at "Leasing cameras" (contention/fail)
      monitor.done("lease");
      triple = t;
      const projectionPipes = { L: nodeId.undistort(t.leases.L.camera.serial), R: nodeId.undistort(t.leases.R.camera.serial) };
      const { nodes, labels } = tripleNodes({ leases: t.leases });
      for (const role of ["L", "R"] as const)
        nodes[projectionPipes[role]] = undistortNode(t.leases[role].camera, { homography: true, ringCapacity: 2, transparentBorder: true });
      ownGraph(scope, "calibrate-distortion").apply({ nodes, labels });
      files.attach(scope, t);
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
      scope.push(
        trackers.L.onDetection(() => {
          publishDetections();
          void computeProjection("L");
        }),
      );
      scope.push(
        trackers.C.onDetection(() => {
          onCenterDetection();
          void computeProjection("L");
          void computeProjection("R");
        }),
      );
      scope.push(
        trackers.R.onDetection(() => {
          publishDetections();
          void computeProjection("R");
        }),
      );
      // Publish the triple's config path so the renderer opens the per-triple doc
      // for live marker spacing.
      s.setState("configPath", t.configPath);
      scope.defer(() => s.setState("configPath", []));

      // Park at origin until the first center detection retargets the mirrors.
      motion = useMotionLease(scope, {
        owner: "calibrate-distortion", from: nodeId.detect(t.leases.C.camera.serial), triple: t, aim: pushTarget,
        refused: (refused) => s.telemetry({ refused }), halted: motionStatus.halted,
      });
      scope.defer(() => {
        motion = null;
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
        motionStatus.set(null);
      },
      commands: {
        async setTargetId({ role, id }) {
          s.setState("targetId", { ...s.state.targetId, [role]: id });
          retarget(trackers, role, id);
        },
        ...files.commands,
      },
      busy() {
        return files.busy();
      },
    };
  });
}
