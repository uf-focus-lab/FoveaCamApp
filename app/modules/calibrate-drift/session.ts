// calibrate-drift session: measures and stores the angular offset between where
// the extrinsic regression predicts the wide camera sees each marker and where it
// does. Three marker trackers and a centring servo keep the mirrors on the markers.

import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import { rawMotionCalibration, type CalibratedTriple } from "@orchestrator/calibration";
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
import { activeController, type Controller } from "@orchestrator/controller";
import { motionNode, type MotionLease } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { startServo, type MarkerTracker, type Servo } from "@orchestrator/marker-tracker";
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
async function saveDriftToController(triple: CalibratedTriple, drift: DriftPair): Promise<void> {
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
type DriftPair = { L: Point2d | null; R: Point2d | null };

export default function calibrateDriftSession(
  broker: PipeBroker,
  rawPipes: RawPipeRegistry,
  compress?: CompressPipeSeam,
): ServerSession<typeof calibrateDrift> {
  return defineResourceSession("calibrate-drift", calibrateDrift, (s) => {
    let triple: CalibratedTriple | null = null;
    // Drift is measured against the raw fovea angle: these conversions carry no stored drift.
    let raw: ReturnType<typeof useCoordinateConversions> | null = null;
    let trackers: Record<Role, MarkerTracker> | null = null;
    let servo: Servo | null = null;
    let motion: MotionLease | null = null;
    let calibratedFor: Controller | null = null;
    let saved: DriftPair = { L: null, R: null };
    const media = captureAndRecord("calibrate-drift", s, { broker, rawPipes, compress },
      "calibrate-drift: raw stacks, no per-shot mirror pose (no wrap)");

    function angularFromCenter(): Point2d | null {
      if (!triple?.undistort || !trackers) return null;
      const c = trackers.C.centerAbsolute;
      if (!c) return null;
      return triple.undistort.angular([c], true)[0];
    }

    /** The modelled mirror volts of both eyes now; null before any plan. */
    function mirrorPos(): { left: Point2d; right: Point2d } | null {
      if (!motion || !motionNode().connected) return null;
      const pose = motion.poseAt(hostNowNs());
      const volts = (eye: EyePose | null | undefined) => eye?.mirror?.volts ?? eye?.volts ?? null;
      const left = volts(pose?.left);
      const right = volts(pose?.right);
      return left && right ? { left, right } : null;
    }

    /** Raw volts with the rig's lag, re-applied for a newly active controller. */
    function calibrate(): void {
      const controller = activeController();
      if (!motion || !triple || !controller || calibratedFor === controller) return;
      calibratedFor = controller;
      motion.setCalibration(
        rawMotionCalibration(controller, { L: triple.leases.L.camera.serial, R: triple.leases.R.camera.serial }),
      );
    }

    function removeDrift(r: Point2d, d: Point2d | null): Point2d {
      return { x: r.x - (d?.x ?? 0), y: r.y - (d?.y ?? 0) };
    }

    function deriveDrift(fovea: Point2d | null): Point2d | null {
      const r = angularFromCenter();
      return r && fovea ? { x: r.x - fovea.x, y: r.y - fovea.y } : null;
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
        kp: s.state.servoGain,
        owner: "calibrate-drift",
        originLeft: () => {
          const r = angularFromCenter();
          return r && raw ? raw.A2V.L(removeDrift(r, saved.L)) : { x: 0, y: 0 };
        },
        originRight: () => {
          const r = angularFromCenter();
          return r && raw ? raw.A2V.R(removeDrift(r, saved.R)) : { x: 0, y: 0 };
        },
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
      scope.defer(() => {
        triple = null;
        raw = null;
      });
      monitor.start("config");
      const doc = await wait(scope, read<{ drift_l?: Point2d; drift_r?: Point2d }>(t.configPath, {}));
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
      scope.defer(async () => {
        const held = motion;
        motion = null;
        calibratedFor = null;
        await held?.release();
      });
      calibrate();
      startDriftServo();
      scope.defer(() => {
        servo?.stop();
        servo = null;
      });
      monitor.done("servo");

      s.telemetry({ ready: true });

      // Publish the mirror pose and the live derived drift at a modest rate;
      // applies the raw calibration for a newly active controller.
      const timer = setInterval(() => {
        calibrate();
        if (!raw) return;
        const c = mirrorPos();
        // Gate each eye on its tracker's live lock — unlocked → meaningless → null.
        s.telemetry({
          mirror: c,
          derived: {
            L: gateOnLock(c ? deriveDrift(raw.V2A.L(c.left)) : null, trackers?.L),
            R: gateOnLock(c ? deriveDrift(raw.V2A.R(c.right)) : null, trackers?.R),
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
        s.resetTelemetry(["ready", "detection", "center_angle", "derived", "mirror"]);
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
          if (!triple || !raw) return;
          const c = mirrorPos();
          if (!c) return;
          // Commit only an eye whose tracker is locked; else keep the saved value.
          const canL = !!trackers?.L.target;
          const canR = !!trackers?.R.target;
          const nextL = role !== "R" && canL ? deriveDrift(raw.V2A.L(c.left)) : saved.L;
          const nextR = role !== "L" && canR ? deriveDrift(raw.V2A.R(c.right)) : saved.R;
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
