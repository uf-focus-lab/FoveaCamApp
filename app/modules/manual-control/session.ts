// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Manual-control session — a calibrated L/C/R triple steered by hand: the
// mirrors follow whatever `steer` last set through the motion node, which plans
// the slew. Behavior spec:
// docs/spec/application/manual-control.md.

import { callerOf, type Author, type ServerSession } from "@orchestrator/runtime";
import { defineRigApp, type Rig, type Visit } from "@orchestrator/rig-app";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, type MotionSession } from "@orchestrator/motion-session";
import { modelledVolts } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { ORIGIN_POS, radians, VOLT_TELEMETRY_INTERVAL_MS } from "@orchestrator/fovea-pipeline";
import { activeController } from "@orchestrator/controller";
import { resolveBaseline } from "@lib/calibration-data";
import { withinRange } from "@lib/mirror-refusal";
import { createTriggerSync, type PairExposureRequest } from "@orchestrator/trigger-sync";
import { sizeOf } from "@orchestrator/graph-nodes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { CaptureShot } from "@orchestrator/capture-node";
import { type Aim, manualControl, type SplitVolts } from "./contract";
import { centerPipe, manualControlGraph } from "./graph";
import { unifiedSplit, eyeTargets, splitFlags, withinReach } from "./split";
import { matToArray } from "@lib/mat";
import { createQMatrix, deriveFoveaIntrinsics, inverseTriangulate, vergeToDistance } from "@lib/stereo";
import { RECT } from "@lib/util/geometry";
import type { Point2d } from "core/Geometry";
import { EYES, type Eye, type Pos } from "@lib/eyes";

export default function manualControlSession(): ServerSession<typeof manualControl> {
  return defineRigApp("manual-control", manualControl, {
    steps: [
      { id: "pipes", label: "Building the stream graph" },
      { id: "controller", label: "Wiring controller" },
    ],
    async open(rig, s) {
      const triple = await rig.cameras();
      return triple && openVisit(rig, triple, s);
    },
    moves: ["steer"],
    expose: () => ({ steer: null }),
  });
}

function openVisit(rig: Rig, triple: CalibratedTriple, s: ServerSession<typeof manualControl>): Visit<typeof manualControl> {
  const { scope, step, every } = rig;
  const graph = rig.graph();
  const { undistort, conv, planned, leases: { L, R, C } } = triple;
  const baseline = resolveBaseline(triple.baselineMm);
  const wide = sizeOf(C.camera);

  // Modelled mirror volts, refreshed from the motion node for the capture
  // snapshot and the pose telemetry.
  const volts: Record<Eye, Pos> = { L: { ...ORIGIN_POS }, R: { ...ORIGIN_POS } };

  function refreshVolts(): boolean {
    const pose = motion?.lease.poseAt(hostNowNs());
    let moved = false;
    for (const eye of EYES) {
      const v = modelledVolts(pose, eye);
      if (!v || (v.x === volts[eye].x && v.y === volts[eye].y)) continue;
      volts[eye] = { x: v.x, y: v.y };
      moved = true;
    }
    return moved;
  }

  // An eye without a pin follows the unified solution (spec §split).
  function pin(volts: SplitVolts, by?: Author): void {
    const limits = motion?.lease.limits();
    const pins = { l: volts.l && withinRange(volts.l, limits?.L.rangeVolts), r: volts.r && withinRange(volts.r, limits?.R.rangeVolts) };
    s.setState("pins", pins, by);
    s.telemetry({ split: splitFlags(pins) });
  }

  // --- targeting ---------------------------------------------------------

  /** The per-eye angles of one aim; what it leaves open the sliders give. */
  const solve = ({ angle, distance_mm, shift_deg }: Aim) =>
    inverseTriangulate(angle, baseline, distance_mm ?? vergeToDistance(s.state.verge, baseline), radians(shift_deg ?? s.state.shift));
  const positionOf = (angle: Point2d): Point2d => undistort ? undistort.position([angle], false)[0]! : { x: 0, y: 0 };

  // --- actuation (spec §actuation) -----------------------------------------
  // Each target change goes to the planner once; it plans the slew. Angles
  // need the triple's steering calibration in the motion thread, so nothing
  // is sent before it lands, and the target is re-sent when the calibration
  // or the bound controller changes.

  let motion: MotionSession | null = null;

  const ranges = () => {
    const limits = motion?.lease.limits();
    return { L: limits?.L.rangeVolts, R: limits?.R.rangeVolts };
  };
  let judged = ranges();

  /** Each eye goes to its target or its nearest edge. */
  function follow(): void {
    if (!motion?.aimable) return;
    const angles = solve(s.state.aim);
    const { held, short } = withinReach(angles, s.state.pins, planned, judged = ranges());
    for (const { eye, target } of eyeTargets(angles, held))
      if (!motion.follow(eye, target) && eye !== "both") short[eye] = null;
    s.telemetry({ short });
  }

  /** A command to `eye`: an eye that none named since a halt stays at rest. */
  function command(eye: Eye | "both" = "both"): void {
    if (motion?.aimable) motion.steerable(eye);
    follow();
  }

  /** The range is that of the profile in use, which the controller may grant after the targets went out. */
  function judgeAgain(): void {
    const now = ranges();
    if (now.L !== judged.L || now.R !== judged.R) follow();
  }

  /** Any new aim reunifies the eyes (spec §targeting). */
  function steer(aim: Aim, target: Point2d, by: Author): void {
    pin(unifiedSplit(), by);
    s.setState("aim", aim, by);
    s.telemetry({ target, target_angle: aim.angle });
    command();
  }

  // --- capture ----------------------------------------------------------------

  /** The capture shot's calibration-derived transforms + per-resource metadata
   *  (spec §capture); null without the center calibration. */
  function shot(reset: boolean, indexed: boolean): CaptureShot | null {
    if (!undistort) return null;
    refreshVolts();
    const zoom = Math.max(1, s.state.zoom);
    const A = { L: conv.V2A.L(volts.L), R: conv.V2A.R(volts.R) };
    const intrinsics = {
      L: deriveFoveaIntrinsics(undistort, A.L, zoom),
      R: deriveFoveaIntrinsics(undistort, A.R, zoom),
    };
    const Q = createQMatrix(intrinsics.L, intrinsics.R, baseline);
    const HL = conv.A2H.L(A.L);
    const HR = conv.A2H.R(A.R);
    const size = { width: wide.width / zoom, height: wide.height / zoom };
    const at = undistort.position([s.state.aim.angle], false)[0]!;
    const rect = RECT.fromCenter(at, size);
    const sensor_size = undistort.sensor_size;
    return {
      reset,
      indexed,
      stackCount: s.state.cap_stack,
      H_L: Array.from(HL as unknown as Float64Array),
      H_R: Array.from(HR as unknown as Float64Array),
      rect,
      meta: {
        wide: reset
          ? { sensor_size, focal: undistort.focal, center: undistort.center, fov: undistort.fov }
          : undefined,
        fovea: { Q: matToArray(Q), baseline, "baseline.unit": "millimeter" },
        left: {
          sensor_size,
          volt: volts.L,
          "volt.unit": "volt",
          angle: A.L,
          "angle.unit": "radian",
          intrinsics: intrinsics.L,
        },
        right: {
          sensor_size,
          volt: volts.R,
          "volt.unit": "volt",
          angle: A.R,
          "angle.unit": "radian",
          intrinsics: intrinsics.R,
        },
      },
    } as CaptureShot;
  }

  // --- trigger-sync (spec §trigger-sync) ------------------------------------

  const motionStatus = createLeaseStatus("manual-control", motion_status => s.telemetry({ motion_status }));

  function exposePairs(request: PairExposureRequest): () => void {
    const held = motion?.lease;
    let id: number | null = null;
    if (held) motionStatus.run("Exposure", () => {
      id = held.expose({
        cameras: request.cameras,
        pulseUs: request.pulseUs,
        afterSettleUs: request.settleUs,
        everyUs: Math.max(1, request.minIntervalMs) * 1000,
      });
    });
    return () => {
      if (held && id !== null) held.cancelExposure(id);
    };
  }

  const triggerSync = createTriggerSync({
    triple: () => triple,
    controller: activeController,
    motion: () => motion?.lease ?? null,
    expose: exposePairs,
    poseReady: () => !!motion?.calibrated && !motion.halted,
    intent: () => s.state.trigger_sync,
    now: () => performance.now(),
    publish: patch => s.telemetry(patch),
  });

  // --- pose telemetry ---------------------------------------------------------

  function publishPose(): void {
    if (!refreshVolts()) return;
    // Per-eye footprint from the mirror pose, so the boxes diverge while
    // split; {0,0} uncalibrated (A2P.C throws — spec §split).
    const px = (eye: Eye): Point2d => undistort ? conv.A2P.C(conv.V2A[eye](volts[eye]), false) : { x: 0, y: 0 };
    s.telemetry({ volt: { L: { ...volts.L }, R: { ...volts.R } }, L_PX: px("L"), R_PX: px("R") });
  }

  // --- opening ----------------------------------------------------------------

  // An aim set before the cameras were leased unpins too, but no eye pinned after it.
  const { l, r } = s.state.pins, aimedAt = s.lastSet("aim");
  if (l || r) pin({ l: s.lastSet("pins.l") > aimedAt ? l : null, r: s.lastSet("pins.r") > aimedAt ? r : null });
  const { angle } = s.state.aim;
  s.telemetry({ baseline, size: wide, target: positionOf(angle), target_angle: angle, split: splitFlags(s.state.pins) });

  step("pipes");
  graph.apply(manualControlGraph(triple));
  if (undistort) {
    s.setState("undistortPipe", centerPipe(triple));
    scope.defer(() => s.setState("undistortPipe", null));
  }

  step("controller");
  motion = rig.mirrors({
    aim: follow, refused: (refused) => s.telemetry({ refused }),
    poseLinks: { L: nodeId.undistort(L.camera.serial), R: nodeId.undistort(R.camera.serial) },
    outputOff: motionStatus.halted,
    halted: (on) => {
      if (on) s.telemetry({ short: { L: null, R: null } });
    },
  });
  scope.defer(() => {
    motion = null;
  });
  // Back to free-run (spec §trigger-sync) while the cameras are leased; the gate
  // closes first so nothing re-arms.
  triggerSync.setActive(true);
  scope.defer(async () => {
    triggerSync.setActive(false);
    await triggerSync.stop();
  });
  every(VOLT_TELEMETRY_INTERVAL_MS, () => {
    publishPose();
    judgeAgain();
    triggerSync.tick();
  });

  rig.files({ center: centerPipe, shot });

  return {
    watch: {
      aim: (aim, _key, by) => steer(aim, positionOf(aim.angle), by),
      pins(pins, _key, by) {
        pin(pins, by);
        command();
      },
      verge: () => command(),
      shift: () => command(),
      // On → engage now if it can, else `trigger_blocked` and the tick tries again.
      trigger_sync(on) {
        void triggerSync.setIntent(on);
      },
    },
    commands: {
      async steer(t, ctx) {
        const by = callerOf(ctx);
        if (t.mode === "angle")
          return steer({ angle: t.value, distance_mm: t.distance_mm ?? null, shift_deg: t.shift_deg ?? null }, positionOf(t.value), by);
        const angle = undistort ? undistort.angular([t.value], false)[0]! : { x: 0, y: 0 };
        steer({ angle, distance_mm: null, shift_deg: null }, t.value, by);
      },
      async splitEye({ side, volt }, ctx) {
        // Pin one eye to the dragged volt, held until any `steer` reunifies
        // (spec §split; the release keeps the pin).
        pin({ ...s.state.pins, [side]: { ...volt } }, callerOf(ctx));
        command(side === "l" ? "L" : "R");
      },
      async previewVolts(queries) {
        return queries.map(({ value, distance_mm, shift_deg }) => {
          const A = solve({ angle: value, distance_mm: distance_mm ?? null, shift_deg: shift_deg ?? null });
          return { l: planned.L.volts(A.l), r: planned.R.volts(A.r) };
        });
      },
    },
  };
}
