// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// split-tracking session — TWO INDEPENDENT single-eye visual servos over the
// leased L/C/R triple. Each fovea runs its own object tracker (hybrid / kcf) on
// its own native thread, tapping that eye's undistort-or-convert pipe; each
// mirror steers INDEPENDENTLY to keep its tracked target at the fovea frame
// CENTER. No stereo/vergence coupling — the two sides never touch each other's
// state. Behavior spec: docs/spec/application/split-tracking.md.
//
// The servos are native: tracker -> servo -> mirror-out -> motion stream. The session
// arms them, steers the mirrors by hand, and shows what the servos report. NO Vue
// (orchestrator zero-Vue boundary).

import { type ServerSession } from "@orchestrator/runtime";
import {
  defineResourceSession,
  type ResourceScope,
} from "@orchestrator/resource-session";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, useMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { activeController } from "@orchestrator/controller";
import { modelledVolts } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { errorLine } from "@lib/util/errors";
import { report } from "@orchestrator/diagnostics";
import { ORIGIN_POS, VOLT_TELEMETRY_INTERVAL_MS } from "@orchestrator/fovea-pipeline";
import { ownGraph, type OwnedGraph } from "@orchestrator/graph";
import { sizeOf, type TrackerType } from "@orchestrator/graph-nodes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { captureAndRecord, openTriple } from "@orchestrator/triple-app";
import type { Point2d, Rect, Size } from "core/Geometry";
import type { Pos } from "@lib/eyes";
import type { ServoResult } from "core/Graph";
import type { Target } from "core/Motion";
// Direct core import in a session — accepted precedent (disparity-scope): the
// PURE logic lives in tracking.ts/graph.ts so vitest never loads the addon.
import { tracker as trackerOf, type KcfTracker } from "core/Tracker";
import { emptyServoStats, splitTracking, type Eye, type ServoTelemetry } from "./contract";
import { tileRect, type PidGains, type TileSize } from "./tracking";
import { frameCenter, mirrorNode, radPerPx, servoNode, splitTrackingGraph, trackerNode, type ServoParams } from "./graph";

const EYES = ["L", "R"] as const;

export default function splitTrackingSession(): ServerSession<typeof splitTracking> {
  return defineResourceSession("split-tracking", splitTracking, (s) => {
    let triple: CalibratedTriple | null = null;
    let motion: MotionSession | null = null;

    let graph: OwnedGraph | null = null;
    const files = captureAndRecord("split-tracking", s,
      "split-tracking: raw stacks, no per-shot mirror pose (no wrap)");

    // --- per-eye tracker + servo state (fully independent per side) ----------
    const tk: Record<Eye, KcfTracker | null> = { L: null, R: null };
    let runningTrackerType: TrackerType | null = null;
    /** Each eye's servo as declared; `run` counts the arms, 0 while it is off. */
    const servo: Record<Eye, ServoParams> = {
      L: { gains: s.state.gains, goal: ORIGIN_POS },
      R: { gains: s.state.gains, goal: ORIGIN_POS },
    };
    const armed: Record<Eye, boolean> = { L: false, R: false };
    const arms: Record<Eye, number> = { L: 0, R: 0 };
    /** Last (re-)armed / tracked center per eye. */
    const lastCenter: Record<Eye, Point2d> = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };
    /** Per-eye frame size (fovea image px). */
    const size: Record<Eye, Size> = {
      L: { width: 0, height: 0 },
      R: { width: 0, height: 0 },
    };
    /** Each eye's target when no servo moves it: where its servo left it, or
     *  volts after a manual steer. */
    const target: Record<Eye, Target> = { L: { volts: ORIGIN_POS }, R: { volts: ORIGIN_POS } };
    /** Where each eye's next run starts. */
    const angle: Record<Eye, Pos> = { L: { ...ORIGIN_POS }, R: { ...ORIGIN_POS } };
    /** Modelled mirror volts per eye, refreshed by the telemetry tick. */
    const volt: Record<Eye, Pos> = { L: { ...ORIGIN_POS }, R: { ...ORIGIN_POS } };

    const motionStatus = createLeaseStatus("split-tracking", blocked => {
      s.telemetry({ blocked });
      if (blocked) report("split-tracking", blocked.title, "warning");
    });
    const publishBlocked = motionStatus.set;
    /** A lost target or a missing calibration clears once this eye servos again. */
    function clearEyeBlock(eye: Eye): void {
      const b = motionStatus.current();
      if (b && (b.kind === "lost" && b.eye === eye || b.kind === "uncalibrated")) publishBlocked(null);
    }

    /** A steering command tries a refused output again. */
    function clearOutput(): void {
      if (motionStatus.current()?.kind === "output") publishBlocked(null);
    }

    function setServo(eye: Eye, change: Partial<ServoParams>): void {
      servo[eye] = { ...servo[eye], ...change };
      graph?.setParams<"servo">(servoNode(eye), servo[eye]);
    }

    // --- actuation --------------------------------------------------------
    // Angles wait for the triple's motion calibration; a reconnect or a new
    // calibration sends both targets again.

    function aim(eye: Eye): void {
      if (motion?.aimable) motion.follow(eye, target[eye]);
    }

    const servoStats: Record<Eye, ServoTelemetry> = { L: emptyServoStats(), R: emptyServoStats() };

    function refreshVolts(): void {
      const pose = motion?.lease.poseAt(hostNowNs());
      for (const eye of EYES) {
        const v = modelledVolts(pose, eye);
        if (v) volt[eye] = { x: v.x, y: v.y };
      }
    }

    // --- what the servos report ---------------------------------------------
    // Local mirrors of the two per-eye records (the runtime doesn't hand back
    // the last telemetry/state object), published whole on each change.
    type TrackedView = { center: Point2d | null; bbox: Rect | null; found: boolean } | null;
    let trackedTele: Record<Eye, TrackedView> = { L: null, R: null };
    let trackingState: Record<Eye, boolean> = { L: false, R: false };

    function setTracked(eye: Eye, view: TrackedView): void {
      trackedTele = { ...trackedTele, [eye]: view };
      s.telemetry({ tracked: trackedTele });
    }
    function setTracking(eye: Eye, on: boolean): void {
      if (trackingState[eye] === on) return;
      trackingState = { ...trackingState, [eye]: on };
      s.telemetry({ tracking: trackingState });
    }

    /** Stops servoing this eye; its mirror holds. */
    function release(eye: Eye): void {
      if (armed[eye]) target[eye] = { angles: { ...angle[eye] } };
      armed[eye] = false;
      motion?.drive(eye, null);
      setServo(eye, { run: 0 });
      setTracking(eye, false);
    }

    /** Shows one result of the eye's servo, which has already acted on it. */
    function onServo(eye: Eye, r: ServoResult): void {
      if (!armed[eye] || r.run !== arms[eye]) return;
      const stats = servoStats[eye];
      stats.latencyMs = r.latencyMs;
      stats.used = r.used;
      stats.skipped = r.skipped;
      if (r.stepped) {
        angle[eye] = r.aim;
        target[eye] = { angles: r.aim };
      }
      if (r.lost) {
        release(eye);
        publishBlocked({ kind: "lost", eye });
        setTracked(eye, { center: lastCenter[eye], bbox: null, found: false });
        return;
      }
      if (!r.found || !r.center || !r.bbox) return;
      lastCenter[eye] = r.center;
      setTracked(eye, { center: r.center, bbox: r.bbox, found: true });
      if (!r.steering) {
        publishBlocked({ kind: "uncalibrated", detail: "wide intrinsic" });
        setTracking(eye, false);
        return;
      }
      stats.errorPx = r.errorPx ?? null;
      stats.correctionRad = r.correctionRad ?? null;
      if (r.stepped) {
        motion?.answered(eye, r.refused ?? null);
        clearEyeBlock(eye);
      }
      setTracking(eye, true);
    }

    /** (Re-)arm one eye's tracker on the FIXED frame-center tile with the
     *  current tile size and start its servo. A re-arm goes on from the
     *  servo's own aim. */
    function armEye(eye: Eye): void {
      if (!tk[eye] || !size[eye].width || !triple || motion && !motion.steerable()) return;
      const center = frameCenter(triple, eye);
      lastCenter[eye] = center; // sane if it is lost before the first result
      tk[eye]!.arm(tileRect(center, s.state.tile, size[eye]));
      setServo(eye, { run: ++arms[eye], from: armed[eye] ? undefined : { ...angle[eye] } });
      armed[eye] = true;
      motion?.drive(eye, mirrorNode(eye));
      setTracking(eye, true);
      clearEyeBlock(eye);
    }

    let unread: Array<() => void> = [];
    let unlinkPoses: Array<() => void> = [];

    function linkPoses(): void {
      if (!motion || !runningTrackerType) return;
      unlinkPoses = EYES.map((eye) => motion!.lease.linkPose(eye, servoNode(eye)));
    }

    /** The graph without trackers; the links into their servos go first. */
    function stopTrackers(): void {
      if (!graph || !triple) return;
      for (const eye of EYES) release(eye);
      for (const end of [...unread, ...unlinkPoses]) end();
      unread = [];
      unlinkPoses = [];
      runningTrackerType = null;
      for (const eye of EYES) tk[eye] = null;
      graph.apply(splitTrackingGraph(triple, null));
    }

    /** Runs the first of `types` that starts on both foveas. When none does,
     *  the mirrors take the pads only. */
    function startTrackers(types: readonly TrackerType[]): void {
      if (!graph || !triple) return;
      let fault: string | null = null;
      for (const type of types) {
        try {
          graph.apply(splitTrackingGraph(triple, type, servo));
          for (const eye of EYES) tk[eye] = trackerOf(trackerNode(triple, eye));
          unread = EYES.map((eye) => graph!.tap<ServoResult>(servoNode(eye), "display", (r) => onServo(eye, r)));
          runningTrackerType = type;
          linkPoses();
          break;
        } catch (error) {
          fault ??= errorLine(error);
          report("split-tracking", `tracker ${type} did not start: ${errorLine(error)}`, "warning");
          stopTrackers();
        }
      }
      s.telemetry({ tracker_fault: runningTrackerType ? null : fault });
    }

    /** Hands both eyes to the other engine; an armed eye re-arms. A tracker
     *  being read cannot be replaced, so the old ones go first. */
    function swapTrackers(type: TrackerType): void {
      if (!graph || !triple || type === runningTrackerType) return;
      const before = runningTrackerType, wasArmed = { ...armed };
      stopTrackers();
      startTrackers(before ? [type, before] : [type]);
      for (const eye of EYES) if (wasArmed[eye]) armEye(eye);
      if (runningTrackerType && runningTrackerType !== s.state.tracker_type) s.setState("tracker_type", runningTrackerType);
    }

    // --- lifecycle --------------------------------------------------------

    async function activateSession(scope: ResourceScope): Promise<void> {
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "pipes", label: "Building the stream graph" },
        { id: "trackers", label: "Starting trackers" },
        { id: "controller", label: "Wiring controller" },
      ]);

      monitor.start("lease");
      const t = await openTriple(scope, s); // drains LAST
      if (!t) return; // frozen at "Leasing cameras" (contention/fail)
      triple = t;
      monitor.done("lease");

      monitor.start("pipes");
      for (const eye of EYES) {
        size[eye] = sizeOf(t.leases[eye].camera);
        servo[eye] = { gains: { ...s.state.gains }, goal: frameCenter(t, eye), radPerPx: radPerPx(t, eye) };
      }
      s.telemetry({ size: { L: { ...size.L }, R: { ...size.R } } });
      graph = ownGraph(scope, "split-tracking");
      scope.defer(() => {
        graph = null;
        runningTrackerType = null;
        for (const eye of EYES) {
          tk[eye] = null;
          armed[eye] = false;
        }
      });
      graph.apply(splitTrackingGraph(t, null));
      // The views' pipes, warped by the linked mirror pose; null before calibration.
      const warped = (eye: Eye) => (t.undistort ? nodeId.undistort(t.leases[eye].camera.serial) : null);
      const undistortEye = { L: warped("L"), R: warped("R") };
      s.setState("undistort", undistortEye);
      scope.defer(() => s.setState("undistort", { L: null, R: null }));
      monitor.done("pipes");

      monitor.start("trackers");
      startTrackers([s.state.tracker_type as TrackerType]);
      monitor.done("trackers");

      monitor.start("controller");
      motion = useMotionLease(scope, {
        owner: "split-tracking",
        triple: t,
        poseLinks: undistortEye,
        aim: () => {
          for (const eye of EYES) aim(eye);
        },
        refused: (refused) => s.telemetry({ refused }),
        halted: (on) => {
          if (on) for (const eye of EYES) release(eye);
        },
        outputOff: motionStatus.halted,
      });
      linkPoses();
      scope.defer(() => {
        for (const end of [...unread, ...unlinkPoses]) end();
        unread = [];
        unlinkPoses = [];
        motion = null;
      });
      scope.defer(
        motion.lease.onFault((fault) => {
          if (fault.source === "actuation") return motionStatus.fault(fault);
          if (fault.lane) setServo(fault.lane, { resume: (servo[fault.lane].resume ?? 0) + 1 });
        }),
      );

      // Telemetry tick: publishes the mirror volts and flips `blocked` when
      // the controller is missing.
      {
        const ticker = setInterval(() => {
          const c = activeController();
          if (!c || !c.connected) publishBlocked({ kind: "noController" });
          else if (motionStatus.current()?.kind === "noController") publishBlocked(null);
          refreshVolts();
          s.telemetry({ volt: { L: { ...volt.L }, R: { ...volt.R } },
            servo: { L: { ...servoStats.L }, R: { ...servoStats.R } } });
        }, VOLT_TELEMETRY_INTERVAL_MS);
        scope.defer(() => clearInterval(ticker));
      }

      files.attach(scope, t);

      s.telemetry({ ready: true });
      monitor.done("controller");
      monitor.complete(); // spin-up finished — clear the overlay
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        // After the full drain (leases already released). Reset session-local
        // state so a re-entry starts clean.
        for (const eye of EYES) {
          armed[eye] = false;
          size[eye] = { width: 0, height: 0 };
          volt[eye] = { ...ORIGIN_POS };
          angle[eye] = { ...ORIGIN_POS };
          target[eye] = { volts: ORIGIN_POS };
        }
        trackedTele = { L: null, R: null };
        trackingState = { L: false, R: false };
        motionStatus.set(null);
        s.resetTelemetry(["ready", "tracker_fault", "tracked", "tracking", "volt", "blocked"]);
      },
      commands: {
        async steerEye({ eye, volt: v }) {
          // Manual mirror steer (PosView voltage pad): stop this eye's
          // servo/tracker and follow the volts; a later arm servos on from the
          // matching angle. No arm/seed here.
          release(eye);
          clearOutput();
          target[eye] = { volts: { x: v.x, y: v.y } };
          if (triple) angle[eye] = triple.conv.V2A[eye](v);
          aim(eye);
          clearEyeBlock(eye);
        },
        async armCenter({ eye }) {
          clearOutput();
          armEye(eye);
        },
        async setTrackerType({ type }) {
          swapTrackers(type);
        },
        async setTile(tile: TileSize) {
          s.setState("tile", tile);
          // Re-arm both armed sides live on the fixed center tile (kernel() idiom).
          for (const eye of EYES) if (armed[eye]) armEye(eye);
        },
        async setGains(gains: PidGains) {
          s.setState("gains", gains);
          for (const eye of EYES) setServo(eye, { gains: { ...gains } });
        },
        ...files.commands,
      },
      watch: {
        // Tile / gains are also settable via commands; the watches keep a direct
        // state seed (e.g. URL) applied on activate.
        tile() {
          for (const eye of EYES) if (armed[eye]) armEye(eye);
        },
        gains(g) {
          for (const eye of EYES) setServo(eye, { gains: { ...(g as PidGains) } });
        },
        tracker_type(type) {
          swapTrackers(type as TrackerType);
        },
      },
      busy() {
        return files.busy();
      },
    };
  });
}
