// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// calibrate-distortion session — projector-alignment/homography validation.
// Three MarkerTrackers; natively, the center's marker points both mirrors
// (`marker-aim`). Per-fovea projection: main
// computes a homography per detection and feeds the native projection pipes.

import { ConnectorError } from "@lib/connector/types";
import { type ServerSession } from "@orchestrator/runtime";
import { defineRigApp, type Rig, type Visit } from "@orchestrator/rig-app";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, followBlock, haltBlock, type MotionSession } from "@orchestrator/motion-session";
import { markerAimNodes } from "@orchestrator/marker-servo";
import { markerNodes, tripleNodes, undistortNode } from "@orchestrator/graph-nodes";
import { modelledVolts } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { pushHomography } from "core/Aravis";
import { findHomography } from "core/Vision";
import { area, type Point2d } from "core/Geometry";
import { type MarkerTracker } from "@orchestrator/marker-tracker";
import { detectionViews, retarget } from "@orchestrator/marker-calibration";
import { nodeId } from "@lib/orchestrator/graph-contract";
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
  return defineRigApp("calibrate-distortion", calibrateDistortion, {
    steps: [
      { id: "trackers", label: "Starting trackers" },
      { id: "controller", label: "Wiring controller" },
    ],
    settings: {
      setTargetId: ({ role, id }, { targetId }) => ({ targetId: { ...targetId, [role]: id } }),
    },
    async open(rig, s) {
      const triple = await rig.cameras();
      return triple && openVisit(rig, triple, s);
    },
    moves: ["follow"],
    expose: (_state, telemetry) => ({ follow: followBlock(telemetry) }),
  });
}

/** One visit of the app: everything it knows, from the cameras leased to the app closed. */
function openVisit(rig: Rig, triple: CalibratedTriple, s: ServerSession<typeof calibrateDistortion>): Visit<typeof calibrateDistortion, "setTargetId"> {
  const { scope, step } = rig;
  let trackers: Record<Role, MarkerTracker> | null = null;
  let motion: MotionSession | null = null;
  let centerAngle: Point2d | null = null;
  const motionStatus = createLeaseStatus("calibrate-distortion", (motion_status) => s.telemetry({ motion_status }));

  function publishDetections(): void {
    if (!trackers) return;
    s.telemetry({ detection: detectionViews(trackers) });
  }

  function onCenterDetection(): void {
    if (!triple.undistort || !trackers) return;
    const c = trackers.C.centerAbsolute;
    centerAngle = c ? triple.undistort.angular([c], true)[0] : null;
    publishMirror();
    publishDetections();
  }

  function publishMirror(): void {
    const pose = motion?.lease.poseAt(hostNowNs());
    const volts = (eye: Eye) => modelledVolts(pose, eye) ?? ORIGIN;
    s.telemetry({ mirror: pose ? { left: volts("L"), right: volts("R") } : null });
  }

  const projectionPipes = { L: nodeId.undistort(triple.leases.L.camera.serial), R: nodeId.undistort(triple.leases.R.camera.serial) };
  const { nodes, labels } = tripleNodes({ leases: triple.leases });
  for (const role of ["L", "R"] as const)
    nodes[projectionPipes[role]] = undistortNode(triple.leases[role].camera, { homography: true, ringCapacity: 2, transparentBorder: true });
  Object.assign(nodes, markerNodes({ L: triple.leases.L.camera, C: triple.leases.C.camera, R: triple.leases.R.camera }));
  const { undistort } = triple;
  const aimAt = undistort && (() => ({ cal: undistort.calibration, id: s.state.targetId.C }));
  const aimed = aimAt && markerAimNodes("calibrate-distortion", triple.leases.C.camera, aimAt());
  Object.assign(nodes, aimed?.nodes);
  const graph = rig.graph();
  graph.apply({ nodes, labels });
  step("trackers");
  trackers = createTrackerTriple(
    { L: triple.leases.L.camera, C: triple.leases.C.camera, R: triple.leases.R.camera },
    s.state.targetId,
    { internal: true },
  );
  scope.defer(() => {
    trackers = stopTriple(trackers);
  });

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

  step("controller");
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
  s.setState("configPath", triple.configPath);
  scope.defer(() => s.setState("configPath", []));

  motion = rig.mirrors({
    aim: () => {}, refused: (refused) => s.telemetry({ refused }), stands: motionStatus.set,
  });
  const held = motion;
  scope.defer(() => {
    motion = null;
  });
  if (aimed) {
    scope.push(graph.tap<{ refused?: string }>(aimed.aim, "telemetry", ({ refused }) => {
      for (const eye of ["L", "R"] as const) held.answered(eye, refused ?? null);
    }));
    for (const eye of ["L", "R"] as const) held.drive(eye, aimed.mirror);
  }

  rig.files({ note: "calibrate-distortion: raw stacks, no per-shot mirror pose (no wrap)" });

  return {
    commands: {
      async follow() {
        if (!motion?.steerable()) throw new ConnectorError(motion ? "halted" : "not_ready", motion ? haltBlock()! : "The app is not ready.");
      },
    },
    watch: {
      targetId(ids) {
        for (const role of ["L", "C", "R"] as const) retarget(trackers, role, ids[role]);
        if (aimed) graph.setParams<"marker-aim">(aimed.aim, aimAt());
      },
    },
  };
}
