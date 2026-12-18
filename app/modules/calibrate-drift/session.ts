// calibrate-drift session: measures and stores each fovea's pointing drift, the
// angle between where the wide camera sees a marker and where the eye's steering
// fit looks while the fovea centers it. Three marker trackers and an own-angle
// servo keep the mirrors on the markers.

import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { keepLeaseCalibrated, type LeaseCalibration } from "@orchestrator/lease-calibration";
import { rawSteering } from "@lib/motion-calibration";
import { driftBetween, withoutDrift, type EyeDrifts, type PointingDrift } from "@lib/pointing-drift";
import { foveaPixelOffset } from "@lib/fovea-angle";
import { list, read, update } from "@orchestrator/store-hub";
import { useCoordinateConversions, type ExtrinsicConversions } from "@lib/coordinate-conversions";
import { saveToController, type ControllerResult } from "@orchestrator/controller-calibration";
import type { SteeringFitInput } from "@lib/controller-calibration";
import {
  EXTRINSIC_STORE,
  isRecordId,
  orderRecordsLatestFirst,
  type CalibrationRecord,
} from "@lib/calibration-records";
import { getCameraKey } from "@lib/camera-config";
import { report } from "@orchestrator/diagnostics";
import { motionNode, type MotionLease } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { startServo, type MarkerTracker, type Servo, type ServoError } from "@orchestrator/marker-tracker";
import { applyPidOverride } from "@orchestrator/pid-node";
import { DisposerBag } from "@orchestrator/session-resources";
import {
  bindDetections,
  createTrackerTriple,
  detectionViews,
  retarget,
  stopTriple,
} from "@orchestrator/marker-calibration";
import type { Point2d } from "core/Geometry";
import type { EyePose } from "core/Motion";
import type { Pos } from "@lib/eyes";
import type { PipeBroker } from "@orchestrator/pipe-session";
import type { RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import { captureAndRecord, openTriple, wait } from "@orchestrator/triple-app";
import { calibrateDrift } from "./contract";
import { gateOnLock } from "./drift-gate";

/** The camera's active extrinsic record ID (the latest bound to it). */
async function extrinsicRecordId(camera: Parameters<typeof getCameraKey>[0]): Promise<string | null> {
  const cameraKey = getCameraKey(camera);
  const ids = (await list(EXTRINSIC_STORE)).filter(isRecordId);
  const records = await Promise.all(ids.map((id) => read<CalibrationRecord | null>([EXTRINSIC_STORE, id], null)));
  const bound = records.filter(
    (r): r is CalibrationRecord =>
      !!r?.inner && r.inner.kind === "extrinsic" && r.outer.associations.some((a) => a.cameraKey === cameraKey),
  );
  return orderRecordsLatestFirst(bound)[0]?.id ?? null;
}

function steeringFit(c: ExtrinsicConversions): SteeringFitInput | null {
  const coefficients = (m: object) => "expansions" in m && "parameters" in m;
  return coefficients(c.A2V) && coefficients(c.V2A) && coefficients(c.A2H) ? (c as unknown as SteeringFitInput) : null;
}

/** Stores both eyes' steering with the saved drift on the controller; the
 *  triple config stays the local copy. */
async function saveDriftToController(triple: CalibratedTriple, drift: EyeDrifts): Promise<void> {
  const results: ControllerResult[] = [];
  for (const role of ["L", "R"] as const) {
    const camera = triple.leases[role].camera;
    const conversions = role === "L" ? triple.inputs.LE : triple.inputs.RE;
    const fit = steeringFit(conversions);
    const id = await extrinsicRecordId(camera);
    if (!fit || !id) throw new Error(`no local extrinsic record for ${role}`);
    results.push({
      kind: "steering",
      role,
      camera: camera.serial,
      id,
      fit,
      drift: drift[role] ?? undefined,
      magnification: conversions.magnification ?? null,
    });
  }
  await saveToController(results);
}

type Role = "L" | "C" | "R";
type Eye = "L" | "R";
const EYE = { left: "L", right: "R" } as const;

/** Half the wide camera's angular field (rad): the largest own angle of its
 *  frame corners. */
function halfField(triple: CalibratedTriple): number | null {
  const camera = triple.leases.C.camera;
  if (!triple.undistort) return null;
  const w = camera.getFeatureInt("Width"), h = camera.getFeatureInt("Height");
  const corners = triple.undistort.angular([{ x: 0, y: 0 }, { x: w, y: 0 }, { x: 0, y: h }, { x: w, y: h }], true);
  const extent = Math.max(...corners.flatMap((a) => [Math.abs(a.x), Math.abs(a.y)]));
  return Number.isFinite(extent) && extent > 0 ? extent : null;
}

export default function calibrateDriftSession(
  broker: PipeBroker,
  rawPipes: RawPipeRegistry,
  compress?: CompressPipeSeam,
): ServerSession<typeof calibrateDrift> {
  return defineResourceSession("calibrate-drift", calibrateDrift, (s) => {
    let triple: CalibratedTriple | null = null;
    // The fovea homographies at a raw own angle; no stored drift.
    let raw: ReturnType<typeof useCoordinateConversions> | null = null;
    let trackers: Record<Role, MarkerTracker> | null = null;
    let servo: Servo | null = null;
    let motion: MotionLease | null = null;
    let calibration: LeaseCalibration | null = null;
    let saved: EyeDrifts = { L: null, R: null };
    const media = captureAndRecord("calibrate-drift", s, { broker, rawPipes, compress },
      "calibrate-drift: raw stacks, no per-shot mirror pose (no wrap)");

    function angularFromCenter(): Point2d | null {
      if (!triple?.undistort || !trackers) return null;
      const c = trackers.C.centerAbsolute;
      if (!c) return null;
      return triple.undistort.angular([c], true)[0];
    }

    /** The modelled raw own angles of both eyes now; null before any plan. */
    function mirrorPos(): { left: Pos; right: Pos } | null {
      if (!motion || !motionNode().connected || !calibration?.ready) return null;
      const pose = motion.poseAt(hostNowNs());
      const angles = (eye: EyePose | null | undefined) => eye?.mirror?.angles ?? eye?.angles ?? null;
      const left = angles(pose?.left);
      const right = angles(pose?.right);
      return left && right ? { left, right } : null;
    }

    function deriveDrift(rawAngle: Point2d | null): PointingDrift | null {
      const r = angularFromCenter();
      return r && rawAngle ? driftBetween(r, rawAngle) : null;
    }

    const markerOffset: ServoError = (side, tracker, setpoint) => {
      const marker = tracker.centerAbsolute;
      const focal = triple?.undistort?.focal;
      if (!marker || !focal || !triple || !raw) return null;
      const eye: Eye = EYE[side];
      const zoom = triple.zoomOverride ?? triple.magnification[eye] ?? 1;
      const center = { x: marker.width / 2, y: marker.height / 2 };
      return foveaPixelOffset({ from: setpoint, homography: raw.A2H[eye](setpoint), center, focal, zoom }, marker);
    };

    function origin(eye: Eye): Point2d {
      const r = angularFromCenter();
      return r ? withoutDrift(r, saved[eye]) : { x: 0, y: 0 };
    }

    function publishDetections(): void {
      if (!trackers) return;
      s.telemetry({
        detection: detectionViews(trackers),
        center_angle: angularFromCenter(),
      });
    }

    /** (Re)start the centering servo with the CURRENT `state.servoGain`. Safe
     *  mid-run: `startServo` re-seeds from the live applied pose, so a retune
     *  never snaps the mirrors. An ENGAGED drag override is carried across the
     *  restart (the operator may be holding a PosView pin while the gain
     *  retunes — silently unpinning would let the fresh servo drive the mirror
     *  away under a held drag); released slots are mirrored to state so a
     *  stale engaged echo can't survive a restart. */
    function startDriftServo(): void {
      const prevL = servo?.override.left?.engaged ? servo.override.left.value : null;
      const prevR = servo?.override.right?.engaged ? servo.override.right.value : null;
      servo?.stop();
      servo = null;
      if (!trackers || !motion) return;
      servo = startServo(trackers.L, trackers.R, {
        motion,
        space: "angles",
        error: markerOffset,
        kp: s.state.servoGain,
        owner: "calibrate-drift",
        originLeft: () => origin("L"),
        originRight: () => origin("R"),
      });
      const restoredL = prevL !== null && !!servo.override.left;
      const restoredR = prevR !== null && !!servo.override.right;
      if (restoredL) servo.override.left!.engage(prevL!);
      if (restoredR) servo.override.right!.engage(prevR!);
      s.setState("pidOverrideL", { engaged: restoredL, value: restoredL ? prevL : null });
      s.setState("pidOverrideR", { engaged: restoredR, value: restoredR ? prevR : null });
    }

    // The servo's gain is fixed at construction, so a retune restarts it, debounced
    // because a slider drag writes state on every tick.
    let servoRetuneTimer: ReturnType<typeof setTimeout> | null = null;
    function retuneServo(): void {
      if (servoRetuneTimer) clearTimeout(servoRetuneTimer);
      servoRetuneTimer = setTimeout(() => {
        servoRetuneTimer = null;
        if (!servo || !trackers) return;
        startDriftServo();
      }, 200);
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
      media.attach(scope, t);
      triple = t;
      raw = useCoordinateConversions({ ...t.inputs, config: {} });
      s.telemetry({ field: halfField(t) });
      scope.defer(() => {
        triple = null;
        raw = null;
      });
      monitor.start("config");
      const doc = await wait(scope, read<{ drift_l?: PointingDrift | null; drift_r?: PointingDrift | null }>(t.configPath, {}));
      saved = { L: doc.drift_l ?? null, R: doc.drift_r ?? null };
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
      const taps = new DisposerBag();
      bindDetections(trackers, taps, publishDetections);
      // Publish the triple's config path so the renderer opens the per-triple doc
      // for live marker spacing.
      s.setState("configPath", t.configPath);
      scope.defer(() => s.setState("configPath", []));
      scope.defer(() => taps.dispose());
      monitor.done("trackers");

      monitor.start("servo");
      motion = motionNode().acquire("calibrate-drift");
      // The servo starts once the raw steering is on the lease, and restarts
      // from the live pose for every newly bound controller.
      calibration = keepLeaseCalibrated({
        owner: "calibrate-drift",
        lease: motion,
        triple: t,
        aim: startDriftServo,
        adjust: rawSteering,
      });
      scope.defer(async () => {
        calibration?.dispose();
        calibration = null;
        const held = motion;
        motion = null;
        await held?.release();
      });
      calibration.refresh();
      scope.defer(() => {
        servo?.stop();
        servo = null;
      });
      monitor.done("servo");

      s.telemetry({ ready: true });

      // Publish the mirror pose and the live derived drift at a modest rate;
      // loads the raw steering for a newly active controller.
      const timer = setInterval(() => {
        calibration?.refresh();
        const c = mirrorPos();
        s.telemetry({
          mirror: c,
          derived: {
            L: gateOnLock(deriveDrift(c?.left ?? null), trackers?.L),
            R: gateOnLock(deriveDrift(c?.right ?? null), trackers?.R),
          },
        });
      }, 200);
      scope.defer(() => clearInterval(timer));

      // Runs first on drain, so a pending retune cannot restart the servo during teardown.
      scope.defer(() => {
        if (servoRetuneTimer) clearTimeout(servoRetuneTimer);
        servoRetuneTimer = null;
      });
      monitor.complete();
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        s.resetTelemetry(["ready", "detection", "center_angle", "derived", "mirror", "field"]);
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
        async updateDrift({ role }) {
          if (!triple) return;
          const c = mirrorPos();
          if (!c) return;
          // Commit only an eye whose tracker is locked; else keep the saved value.
          const canL = !!trackers?.L.target;
          const canR = !!trackers?.R.target;
          const nextL = role !== "R" && canL ? deriveDrift(c.left) : saved.L;
          const nextR = role !== "L" && canR ? deriveDrift(c.right) : saved.R;
          saved = { L: nextL, R: nextR };
          await update(triple.configPath, { drift_l: saved.L, drift_r: saved.R });
          await saveDriftToController(triple, saved).catch((error) =>
            report("calibrate-drift", `Saved locally; controller copy not written: ${(error as Error)?.message ?? error}`, "warning"),
          );
          s.telemetry({ saved });
        },
        async clearDrift({ role }) {
          if (!triple) return;
          saved = {
            L: role !== "R" ? null : saved.L,
            R: role !== "L" ? null : saved.R,
          };
          await update(triple.configPath, { drift_l: saved.L, drift_r: saved.R });
          await saveDriftToController(triple, saved).catch((error) =>
            report("calibrate-drift", `Saved locally; controller copy not written: ${(error as Error)?.message ?? error}`, "warning"),
          );
          s.telemetry({ saved });
        },
        ...media.commands,
      },
      watch: {
        servoGain() {
          retuneServo();
        },
      },
      busy: media.busy,
    };
  });
}
