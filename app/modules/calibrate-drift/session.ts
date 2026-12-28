// calibrate-drift session: measures and stores each fovea's drift against its
// steering fit. Either three marker trackers and an own-angle servo keep the
// mirrors on markers, or a self-calibration takes the mirrors over and solves
// both eyes from what the three cameras see of the scene.
// spec: docs/spec/application/calibration.md#drift

import { callerOf, type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, followBlock, haltBlock, haltReason, useMotionLease, type MotionSession } from "@orchestrator/motion-session";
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
import { OUTPUT_OFF, type StatusView } from "@lib/motion-status";
import { ownGraph } from "@orchestrator/graph";
import { markerNodes, sizeOf, tripleNodes } from "@orchestrator/graph-nodes";
import { captureAndRecord, openTriple } from "@orchestrator/triple-app";
import { ConnectorError } from "@lib/connector/types";
import { matchMagnification } from "@lib/vergence/vergence";
import { resolveBaseline } from "@lib/calibration-data";
import { until } from "@orchestrator/until";
import { calibrateDrift } from "./contract";
import { createSelfCalibration, type SelfCalibrationRig } from "./self-calibrate";
import { createTileMatcher } from "./tile-matcher";
import { gateOnLock } from "./drift-gate";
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
  return defineResourceSession("calibrate-drift", calibrateDrift, (s) => {
    let triple: CalibratedTriple | null = null;
    // The fovea homographies at a raw own angle; no stored drift.
    let raw: ReturnType<typeof useCoordinateConversions> | null = null;
    let trackers: Record<Role, MarkerTracker> | null = null;
    let servo: MarkerServo | null = null;
    let motion: MotionLease | null = null;
    let session: MotionSession | null = null;
    let saved: EyeDrifts = { L: null, R: null };
    const motionStatus = createLeaseStatus("calibrate-drift", (motion_status) => s.telemetry({ motion_status }));
    const media = captureAndRecord("calibrate-drift", s,
      "calibrate-drift: raw stacks, no per-shot mirror pose (no wrap)");

    function angularFromCenter(): Point2d | null {
      if (!triple?.undistort || !trackers) return null;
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

    const deriveDrift = (eye: Eye, rawAngle: Point2d | null) => markerDrift(angularFromCenter(), rawAngle, saved[eye]);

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
      if (!trackers || !motion || !session || !triple || selfCalibration.active) return;
      if (servo) return servo.restart();
      const t = triple, { L, C, R } = t.leases;
      const { drive } = session;
      servo = startMarkerServo({
        owner: "calibrate-drift", lease: motion, drive, cameras: { L: L.camera, C: C.camera, R: R.camera },
        params: (eye) => servoParams(eye, { triple: t, saved, targetId: s.state.targetId, kp: s.state.servoGain }),
      });
      s.setState("pidOverrideL", { engaged: false, value: null });
      s.setState("pidOverrideR", { engaged: false, value: null });
    }

    function stopDriftServo(): void {
      servo?.stop();
      servo = null;
    }

    async function store(t: CalibratedTriple, next: EyeDrifts, applied = false): Promise<void> {
      await storeDrift(t, next, text => report("calibrate-drift", text, "warning"));
      saved = next;
      servo?.refresh();
      s.telemetry({ saved });
      selfCalibration.savedChanged(saved, applied);
    }

    const selfCalibration = createSelfCalibration({
      blocked: () => startBlock({
        ready: !!trackers, motion_status: motionStatus.current(), mirror: mirrorPos(), field: triple?.undistort,
        selfCalibration: { phase: "idle" },
      }),
      publish: (state) => s.telemetry({ selfCalibration: state }),
      open: openRig,
    });

    /** Takes the mirrors from the marker servo and composes the match nodes, until `close`. */
    async function openRig(): Promise<SelfCalibrationRig> {
      const t = triple!, conv = raw!, held = session!, undistort = t.undistort!;
      const zoom = (["L", "R"] as const).map(eye => matchMagnification(t.magnification[eye], 0, t.zoomOverride));
      const zooms = { L: zoom[0]!, R: zoom[1]! };
      const matcher = createTileMatcher(t, zooms);
      stopDriftServo();
      held.steerable(); // `selfCalibrate` is a command
      const size = (eye: Eye) => sizeOf(t.leases[eye].camera);
      const ended = () =>
        !motionNode().connected ? new ConnectorError("not_ready", "The controller disconnected.")
        : held.halted ? new ConnectorError("halted", OUTPUT_OFF)
        : null;
      return {
        baselineMm: resolveBaseline(t.baselineMm),
        saved,
        magnification: { L: t.magnification.L ?? null, R: t.magnification.R ?? null },
        view: {
          toDirection(px) {
            const a = undistort.angular([px], false)[0]!;
            return { x: Math.tan(a.x), y: Math.tan(a.y) };
          },
          toPixel: (d) => undistort.position([{ x: Math.atan(d.x), y: Math.atan(d.y) }], false)[0]!,
          toFrame: (d) => undistort.position([{ x: Math.atan(d.x), y: Math.atan(d.y) }], true)[0]!,
          homography: (eye, at) => Array.from(conv.A2H[eye](at)),
          foveaSize: { L: size("L"), R: size("R") },
          focal: undistort.focal,
          zoom: zooms,
        },
        reaches(eye, at) {
          const limit = held.lease.limits()?.[eye].rangeVolts;
          const v = conv.A2V[eye](at);
          return !limit || Math.max(Math.abs(v.x), Math.abs(v.y)) <= RANGE_MARGIN * limit;
        },
        async move(to, signal) {
          const before = ended();
          if (before) throw before;
          if (!held.follow("both", { angles: [to.L, to.R] }))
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

    async function activateSession(scope: ResourceScope): Promise<void> {
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "config", label: "Loading drift config" },
        { id: "trackers", label: "Starting trackers" },
        { id: "servo", label: "Starting servo" },
      ]);
      monitor.start("lease");
      const t = await openTriple(scope, s);
      if (!t) return;
      monitor.done("lease");
      const { nodes, labels } = tripleNodes({ leases: t.leases });
      ownGraph(scope, "calibrate-drift").apply({
        labels, nodes: { ...nodes, ...markerNodes({ L: t.leases.L.camera, C: t.leases.C.camera, R: t.leases.R.camera }) },
      });
      media.attach(scope, t);
      triple = t;
      raw = useCoordinateConversions({ ...t.inputs, config: {} });
      s.telemetry({ field: halfField(t) });
      scope.defer(() => {
        triple = null;
        raw = null;
      });
      monitor.start("config");
      // The one in use, which is the controller's while its steering is.
      const { drift_l, drift_r } = t.inputs.config;
      saved = { L: drift_l ?? null, R: drift_r ?? null };
      s.telemetry({ saved });
      monitor.done("config");
      monitor.start("trackers");
      trackers = createTrackerTriple(
        { L: t.leases.L.camera, C: t.leases.C.camera, R: t.leases.R.camera },
        s.state.targetId,
      );
      scope.defer(() => {
        trackers = stopTriple(trackers);
      });
      bindDetections(trackers, scope, publishDetections);
      // Publish the triple's config path so the renderer opens the per-triple doc
      // for live marker spacing.
      s.setState("configPath", t.configPath);
      scope.defer(() => s.setState("configPath", []));
      monitor.done("trackers");

      monitor.start("servo");
      // The servo starts once the raw steering is on the lease, and goes on from the
      // live pose with every newly bound controller and with the first command after a halt.
      session = useMotionLease(scope, {
        owner: "calibrate-drift", triple: t, aim: startDriftServo, adjust: rawSteering,
        stands: motionStatus.set,
      });
      motion = session.lease;
      scope.defer(() => {
        session = null;
        motion = null;
      });
      scope.defer(stopDriftServo);
      monitor.done("servo");

      s.telemetry({ ready: true });

      // Publish the mirror pose and the live derived drift at a modest rate.
      const timer = setInterval(() => {
        const c = mirrorPos();
        s.telemetry({
          mirror: c,
          derived: {
            L: gateOnLock(deriveDrift("L", c?.left ?? null), trackers?.L),
            R: gateOnLock(deriveDrift("R", c?.right ?? null), trackers?.R),
          },
        });
      }, 200);
      scope.defer(() => clearInterval(timer));

      scope.defer(() => selfCalibration.stop("The app closed."));
      monitor.complete();
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        selfCalibration.reset();
        s.resetTelemetry(["ready", "detection", "center_angle", "derived", "mirror", "field", "selfCalibration"]);
        motionStatus.set(null);
      },
      commands: {
        async follow() {
          if (selfCalibration.active) throw new ConnectorError("busy", "A self-calibration is running.");
          if (!session?.steerable()) throw new ConnectorError(session ? "halted" : "not_ready", session ? haltBlock()! : "The app is not ready.");
        },
        async setTargetId({ role, id }, ctx) {
          s.setState("targetId", { ...s.state.targetId, [role]: id }, callerOf(ctx));
          retarget(trackers, role, id);
          servo?.refresh();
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
          if (!triple) return;
          if (selfCalibration.active) throw new ConnectorError("busy", "A self-calibration is running.");
          const c = mirrorPos();
          if (!c) return;
          // Commit only an eye whose tracker is locked; else keep the saved value.
          const locked = { L: !!trackers?.L.target, R: !!trackers?.R.target };
          await store(triple, updatedDrifts(role, locked, { L: deriveDrift("L", c.left), R: deriveDrift("R", c.right) }, saved));
        },
        async clearDrift({ role }) {
          if (!triple) return;
          if (selfCalibration.active) throw new ConnectorError("busy", "A self-calibration is running.");
          await store(triple, { L: role !== "R" ? null : saved.L, R: role !== "L" ? null : saved.R });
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
          if (!triple) throw new ConnectorError("not_ready", "The app is not ready.");
          const next = selfCalibration.result(saved);
          setMagnification(triple, selfCalibration.magnification);
          await store(triple, next, true);
          return next;
        },
        async getDrift() {
          return { saved, estimate: selfCalibration.state.estimate };
        },
        ...media.commands,
      },
      watch: {
        servoGain() {
          servo?.refresh();
        },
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
      busy: () => (selfCalibration.active ? "self-calibration in progress" : media.busy()),
    };
  });
}
