// calibrate-drift session: measures and stores each fovea's drift against its
// steering fit. Either three marker trackers and an own-angle servo keep the
// mirrors on markers, or a self-calibration takes the mirrors over and solves
// both eyes from what the three cameras see of the scene.
// spec: docs/spec/application/calibration.md#drift

import { callerOf, type ServerSession } from "@orchestrator/runtime";
import { defineRigApp, type Rig, type Visit } from "@orchestrator/rig-app";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, followBlock, followsFully, haltBlock, haltReason, type MotionSession } from "@orchestrator/motion-session";
import { rawSteering } from "@lib/motion-calibration";
import type { EyeDrifts } from "@lib/pointing-drift";
import { useCoordinateConversions } from "@lib/coordinate-conversions";
import { report } from "@orchestrator/diagnostics";
import { modelledAngles, motionNode, type MotionLease } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import type { MarkerTracker } from "@orchestrator/marker-tracker";
import { startMarkerServo, type MarkerServo, type MarkerServoParams } from "@orchestrator/marker-servo";
import { applyPidOverride } from "@orchestrator/pid-override";
import {
  bindDetections,
  createTrackerTriple,
  detectionViews,
  retarget,
  stopTriple,
} from "@orchestrator/marker-calibration";
import type { Point2d } from "core/Geometry";
import type { Eye, Pos } from "@lib/eyes";
import { OUTPUT_OFF, stoppedTitle, type StatusView } from "@lib/motion-status";
import { markerNodes, sizeOf, tripleNodes } from "@orchestrator/graph-nodes";
import { ConnectorError } from "@lib/connector/types";
import { matchMagnification } from "@lib/vergence/vergence";
import { resolveBaseline } from "@lib/calibration-data";
import { until } from "@orchestrator/until";
import { calibrateDrift } from "./contract";
import { createSelfCalibration, type SelfCalibrationRig } from "./self-calibrate";
import { createTileMatcher } from "./tile-matcher";
import { gateOnLock, updateRefusal } from "./drift-gate";
import { markerDrift, storeDrift, updatedDrifts } from "./drift-store";

/** The measured magnification of each eye, for this session and the next steering record it stores. */
function setMagnification(triple: CalibratedTriple, measured: Record<Eye, number | null>): void {
  for (const [eye, key] of [["L", "LE"], ["R", "RE"]] as const) {
    const magnification = measured[eye];
    if (magnification === null) continue;
    triple.magnification = { ...triple.magnification, [eye]: magnification };
    triple.inputs[key] = { ...triple.inputs[key], magnification };
  }
}

type Role = "L" | "C" | "R";

/** Both modelled mirrors this close to their target, for this long, stand still. */
const SETTLED_RAD = 0.1e-3;
const SETTLED_MS = 120;
const SETTLE_TIMEOUT_MS = 3_000;
/** Part of the mirror's voltage range a self-calibration uses. */
const RANGE_MARGIN = 0.98;

/** Why a self-calibration cannot start, from what the app publishes; null = it can. */
export function startBlock(t: { ready: boolean; motion_status: StatusView | null; mirror: unknown; field: unknown; selfCalibration: { phase: string } }) {
  if (!t.ready || !t.mirror) return { code: "not_ready", message: "The app is not ready." };
  if (!t.field) return { code: "not_ready", message: "The wide camera has no intrinsic calibration." };
  if (t.motion_status?.kind === "halted") return { code: "halted", message: haltReason(t.motion_status) };
  if (t.selfCalibration.phase !== "idle") return { code: "busy", message: "A self-calibration is running." };
  return null;
}

/** What the marker servo of one eye works with. Without the wide intrinsic it has no target. */
export function servoParams(eye: Eye, { triple, saved, targetId, kp }: {
  triple: Pick<CalibratedTriple, "undistort" | "zoomOverride" | "magnification">;
  saved: EyeDrifts; targetId: Record<Eye | "C", number>; kp: number;
}): MarkerServoParams {
  const { undistort, zoomOverride, magnification } = triple;
  return {
    id: targetId[eye],
    kp,
    space: "angles",
    focal: undistort?.focal,
    zoom: zoomOverride ?? magnification[eye] ?? 1,
    wide: undistort ? { cal: undistort.calibration, id: targetId.C } : undefined,
    drift: saved[eye] ?? undefined,
  };
}

/** Half the wide camera's angular field (rad): the largest own angle of its
 *  frame corners. */
function halfField(triple: CalibratedTriple): number | null {
  const camera = triple.leases.C.camera;
  if (!triple.undistort) return null;
  const { width: w, height: h } = sizeOf(camera);
  const corners = triple.undistort.angular([{ x: 0, y: 0 }, { x: w, y: 0 }, { x: 0, y: h }, { x: w, y: h }], true);
  const extent = Math.max(...corners.flatMap((a) => [Math.abs(a.x), Math.abs(a.y)]));
  return Number.isFinite(extent) && extent > 0 ? extent : null;
}

export default function calibrateDriftSession(): ServerSession<typeof calibrateDrift> {
  return defineRigApp("calibrate-drift", calibrateDrift, {
    steps: [
      { id: "config", label: "Loading drift config" },
      { id: "trackers", label: "Starting trackers" },
      { id: "servo", label: "Starting servo" },
    ],
    settings: {
      setTargetId: ({ role, id }, { targetId }) => ({ targetId: { ...targetId, [role]: id } }),
    },
    async open(rig, s) {
      const triple = await rig.cameras();
      return triple && openVisit(rig, triple, s);
    },
    moves: ["follow", "selfCalibrate"],
    expose(_state, telemetry) {
      // `applyDrift` changes how every app steers, so only the app itself offers it.
      return {
        follow: followBlock(telemetry) ?? (telemetry.selfCalibration.phase === "idle" ? null : "A self-calibration is running."),
        selfCalibrate: startBlock(telemetry)?.message ?? null,
        stopSequence: null,
        getDrift: telemetry.ready ? null : "The app is not ready.",
      };
    },
  });
}

/** One visit of the app: everything it knows, from the cameras leased to the app closed. */
function openVisit(rig: Rig, triple: CalibratedTriple, s: ServerSession<typeof calibrateDrift>): Visit<typeof calibrateDrift, "setTargetId"> {
  const { scope, step, every } = rig;
  // The fovea homographies at a raw own angle; no stored drift.
  const raw = useCoordinateConversions({ ...triple.inputs, config: {} });
  let trackers: Record<Role, MarkerTracker> | null = null;
  let servo: MarkerServo | null = null;
  let motion: MotionLease | null = null;
  let session: MotionSession | null = null;
  // The one in use, which is the controller's while its steering is.
  const { drift_l, drift_r } = triple.inputs.config;
  let saved: EyeDrifts = { L: drift_l ?? null, R: drift_r ?? null };
  const motionStatus = createLeaseStatus("calibrate-drift", (motion_status) => s.telemetry({ motion_status }));

  function angularFromCenter(): Point2d | null {
    if (!triple.undistort || !trackers) return null;
    const c = trackers.C.centerAbsolute;
    if (!c) return null;
    return triple.undistort.angular([c], true)[0];
  }

  /** The modelled raw own angles of both eyes now; null before any plan. */
  function mirrorPos(): { left: Pos; right: Pos } | null {
    if (!motion || !motionNode().connected || !session?.calibrated) return null;
    const pose = motion.poseAt(hostNowNs());
    const left = modelledAngles(pose, "L");
    const right = modelledAngles(pose, "R");
    return left && right ? { left, right } : null;
  }

  /** The drift each eye's marker shows now; null for an eye whose marker, or the wide camera's, is not seen. */
  function measuredDrifts(mirrors = mirrorPos()): EyeDrifts {
    const of = (eye: Eye, rawAngle: Point2d | null) => gateOnLock(markerDrift(angularFromCenter(), rawAngle, saved[eye]), trackers?.[eye]);
    return { L: of("L", mirrors?.left ?? null), R: of("R", mirrors?.right ?? null) };
  }

  function publishDetections(): void {
    if (!trackers) return;
    s.telemetry({
      detection: detectionViews(trackers),
      center_angle: angularFromCenter(),
    });
  }

  /** Starts the centering servo, or sends its eyes on from where they stand.
   *  Without the wide intrinsic it only takes the operator's pins. */
  function startDriftServo(): void {
    if (!trackers || !motion || !session || selfCalibration.active) return;
    if (servo) return servo.restart();
    const { L, C, R } = triple.leases;
    const { drive } = session;
    servo = startMarkerServo({
      owner: "calibrate-drift", lease: motion, drive, cameras: { L: L.camera, C: C.camera, R: R.camera },
      params: (eye) => servoParams(eye, { triple, saved, targetId: s.state.targetId, kp: s.state.servoGain }),
    });
    s.setState("pidOverrideL", { engaged: false, value: null });
    s.setState("pidOverrideR", { engaged: false, value: null });
  }

  function stopDriftServo(): void {
    servo?.stop();
    servo = null;
  }

  async function store(next: EyeDrifts, applied = false): Promise<void> {
    await storeDrift(triple, next, text => report("calibrate-drift", text, "warning"));
    saved = next;
    servo?.refresh();
    s.telemetry({ saved });
    selfCalibration.savedChanged(saved, applied);
  }

  const selfCalibration = createSelfCalibration({
    blocked: () => startBlock({
      ready: !!trackers, motion_status: motionStatus.current(), mirror: mirrorPos(), field: triple.undistort,
      selfCalibration: { phase: "idle" },
    }),
    publish: (state) => s.telemetry({ selfCalibration: state }),
    open: openRig,
  });

  /** Takes the mirrors from the marker servo and composes the match nodes, until `close`. */
  async function openRig(): Promise<SelfCalibrationRig> {
    const held = session!, undistort = triple.undistort!;
    const zoom = (["L", "R"] as const).map(eye => matchMagnification(triple.magnification[eye], 0, triple.zoomOverride));
    const zooms = { L: zoom[0]!, R: zoom[1]! };
    const matcher = createTileMatcher(triple, zooms);
    stopDriftServo();
    held.steerable(); // `selfCalibrate` is a command
    const size = (eye: Eye) => sizeOf(triple.leases[eye].camera);
    const ended = () =>
      !motionNode().connected ? new ConnectorError("not_ready", "The controller disconnected.")
      : held.halted ? new ConnectorError("halted", held.lease.stoppedBy ? stoppedTitle(held.lease.stoppedBy) : OUTPUT_OFF)
      : null;
    return {
      baselineMm: resolveBaseline(triple.baselineMm),
      saved,
      magnification: { L: triple.magnification.L ?? null, R: triple.magnification.R ?? null },
      view: {
        toDirection(px) {
          const a = undistort.angular([px], false)[0]!;
          return { x: Math.tan(a.x), y: Math.tan(a.y) };
        },
        toPixel: (d) => undistort.position([{ x: Math.atan(d.x), y: Math.atan(d.y) }], false)[0]!,
        toFrame: (d) => undistort.position([{ x: Math.atan(d.x), y: Math.atan(d.y) }], true)[0]!,
        homography: (eye, at) => Array.from(raw.A2H[eye](at)),
        foveaSize: { L: size("L"), R: size("R") },
        focal: undistort.focal,
        zoom: zooms,
      },
      reaches(eye, at) {
        const limit = held.lease.limits()?.[eye].rangeVolts;
        const v = raw.A2V[eye](at);
        return !limit || Math.max(Math.abs(v.x), Math.abs(v.y)) <= RANGE_MARGIN * limit;
      },
      async move(to, signal) {
        const before = ended();
        if (before) throw before;
        if (!followsFully(held, { angles: [to.L, to.R] }))
          throw ended() ?? new ConnectorError("refused", "The mirrors refused this direction.");
        let since: number | null = null;
        let pose = mirrorPos();
        await until(() => {
          const end = ended();
          if (end) throw end;
          pose = mirrorPos();
          const off = pose && Math.max(Math.hypot(pose.left.x - to.L.x, pose.left.y - to.L.y), Math.hypot(pose.right.x - to.R.x, pose.right.y - to.R.y));
          if (off === null || off > SETTLED_RAD) {
            since = null;
            return false;
          }
          return Date.now() - (since ??= Date.now()) >= SETTLED_MS;
        }, { timeoutMs: SETTLE_TIMEOUT_MS, waitingFor: "mirrors at rest", signal });
        return { L: pose!.left, R: pose!.right };
      },
      match: matcher.match,
      matchMs: matcher.matchMs,
      ended,
      close() {
        try {
          matcher.close();
        } catch (error) {
          report("calibrate-drift", `match nodes: ${(error as Error)?.message ?? error}`);
        }
      },
    };
  }

  const { nodes, labels } = tripleNodes({ leases: triple.leases });
  rig.graph().apply({
    labels, nodes: { ...nodes, ...markerNodes({ L: triple.leases.L.camera, C: triple.leases.C.camera, R: triple.leases.R.camera }) },
  });
  s.telemetry({ field: halfField(triple) });
  step("config");
  s.telemetry({ saved });
  step("trackers");
  trackers = createTrackerTriple(
    { L: triple.leases.L.camera, C: triple.leases.C.camera, R: triple.leases.R.camera },
    s.state.targetId,
  );
  scope.defer(() => {
    trackers = stopTriple(trackers);
  });
  bindDetections(trackers, scope, publishDetections);
  // Publish the triple's config path so the renderer opens the per-triple doc
  // for live marker spacing.
  s.setState("configPath", triple.configPath);
  scope.defer(() => s.setState("configPath", []));

  step("servo");
  // The servo starts once the raw steering is on the lease, and goes on from the
  // live pose with every newly bound controller and with the first command after a halt.
  session = rig.mirrors({
    aim: startDriftServo, adjust: rawSteering, stands: motionStatus.set,
  });
  motion = session.lease;
  scope.defer(() => {
    session = null;
    motion = null;
  });
  scope.defer(stopDriftServo);

  // Publish the mirror pose and the live derived drift at a modest rate.
  every(200, () => {
    const mirror = mirrorPos();
    s.telemetry({ mirror, derived: measuredDrifts(mirror) });
  });

  scope.defer(() => selfCalibration.stop("The app closed."));

  rig.files({ note: "calibrate-drift: raw stacks, no per-shot mirror pose (no wrap)" });

  return {
    commands: {
      async follow() {
        if (selfCalibration.active) throw new ConnectorError("busy", "A self-calibration is running.");
        if (!session?.steerable()) throw new ConnectorError(session ? "halted" : "not_ready", session ? haltBlock()! : "The app is not ready.");
      },
      async pidOverrideL(command, ctx) {
        if ("value" in command && !selfCalibration.active) session?.steerable();
        if (!servo) return;
        s.setState("pidOverrideL", applyPidOverride(servo.override.L, command), callerOf(ctx));
      },
      async pidOverrideR(command, ctx) {
        if ("value" in command && !selfCalibration.active) session?.steerable();
        if (!servo) return;
        s.setState("pidOverrideR", applyPidOverride(servo.override.R, command), callerOf(ctx));
      },
      async updateDrift({ role }) {
        if (selfCalibration.active) throw new ConnectorError("busy", "A self-calibration is running.");
        const next = updatedDrifts(role, measuredDrifts(), saved);
        if (next) return store(next);
        if (!trackers) throw new ConnectorError("not_ready", "The app is not ready.");
        const { code, message } = updateRefusal(role, { L: trackers.L.target, C: trackers.C.target, R: trackers.R.target });
        throw new ConnectorError(code, message);
      },
      async clearDrift({ role }) {
        if (selfCalibration.active) throw new ConnectorError("busy", "A self-calibration is running.");
        await store({ L: role !== "R" ? null : saved.L, R: role !== "L" ? null : saved.R });
      },
      async selfCalibrate(options, ctx) {
        try {
          return await selfCalibration.run(options ?? {}, ctx);
        } finally {
          startDriftServo();
        }
      },
      async stopSequence() {
        await selfCalibration.stop();
      },
      async applyDrift() {
        const next = selfCalibration.result(saved);
        setMagnification(triple, selfCalibration.magnification);
        await store(next, true);
        return next;
      },
      async getDrift() {
        return { saved, estimate: selfCalibration.state.estimate };
      },
    },
    watch: {
      servoGain() {
        servo?.refresh();
      },
      targetId(ids) {
        for (const role of ["L", "C", "R"] as const) retarget(trackers, role, ids[role]);
        servo?.refresh();
      },
    },
    busy: () => (selfCalibration.active ? "self-calibration in progress" : null),
  };
}
