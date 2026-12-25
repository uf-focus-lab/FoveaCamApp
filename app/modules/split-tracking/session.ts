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
// Each tracked result steps that eye's own gaze angle and sends it to the motion
// node (`follow(eye, { angles })`); the planner maps angles to volts with the
// triple's steering calibration. NO Vue (orchestrator zero-Vue boundary).
// Tracker + servo behavior is unverified on hardware.

import { type ServerSession } from "@orchestrator/runtime";
import {
  defineResourceSession,
  type ResourceScope,
} from "@orchestrator/resource-session";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, useMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { activeController } from "@orchestrator/controller";
import { modelledAngles, modelledVolts } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { errorLine } from "@lib/util/errors";
import { report } from "@orchestrator/diagnostics";
import { ORIGIN_POS, VOLT_TELEMETRY_INTERVAL_MS } from "@orchestrator/fovea-pipeline";
import { ownGraph, type OwnedGraph } from "@orchestrator/graph";
import { sizeOf, type TrackerType } from "@orchestrator/graph-nodes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { captureAndRecord, openTriple } from "@orchestrator/triple-app";
import { deriveFoveaIntrinsics } from "@lib/stereo";
import { matchMagnification } from "@lib/vergence/vergence";
import type { Point2d, Rect, Size } from "core/Geometry";
import type { Pos } from "@lib/eyes";
import type { Target } from "core/Motion";
// Direct core import in a session — accepted precedent (disparity-scope): the
// PURE logic lives in tracking.ts/jacobian.ts so vitest never loads the addon.
import { tracker as trackerOf, type KcfTracker } from "core/Tracker";
import { emptyServoStats, splitTracking, type Eye, type ServoTelemetry } from "./contract";
import {
  applyJInv,
  DEFAULT_MAX_STEP_RAD,
  EyeServo,
  reduceResult,
  servoAim,
  tileRect,
  type Mat2,
  type PidGains,
  type SideHandlers,
  type TileSize,
} from "./tracking";
import { eyeJInv } from "./jacobian";
import { splitTrackingGraph, trackerNode } from "./graph";

const EYES = ["L", "R"] as const;

const now = () => performance.now();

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
    /** JS-side auto-follow gate per eye — while false the tracker keeps running
     *  but its results are IGNORED (paused / lost-released). */
    const armed: Record<Eye, boolean> = { L: false, R: false };
    /** Consecutive-miss counters (reduceResult owns them; we just hold them). */
    const misses: Record<Eye, number> = { L: 0, R: 0 };
    /** Last (re-)armed / tracked center per eye — re-arm target on setTile. */
    const lastCenter: Record<Eye, Point2d> = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };
    /** Per-eye frame size (fovea image px) — the servo's goal is the center. */
    const size: Record<Eye, Size> = {
      L: { width: 0, height: 0 },
      R: { width: 0, height: 0 },
    };
    /** Per-eye visual servo (px error → angle delta; PID with anti-windup). */
    const servo: Record<Eye, EyeServo> = {
      L: new EyeServo(s.state.gains, DEFAULT_MAX_STEP_RAD),
      R: new EyeServo(s.state.gains, DEFAULT_MAX_STEP_RAD),
    };
    /** Each eye's current target: its own angle while servoing, volts after a
     *  manual steer. */
    const target: Record<Eye, Target> = { L: { volts: ORIGIN_POS }, R: { volts: ORIGIN_POS } };
    /** Each eye's gaze angle (the servo's accumulator). */
    const angle: Record<Eye, Pos> = { L: { ...ORIGIN_POS }, R: { ...ORIGIN_POS } };
    /** Modelled mirror volts per eye, refreshed by the telemetry tick. */
    const volt: Record<Eye, Pos> = { L: { ...ORIGIN_POS }, R: { ...ORIGIN_POS } };
    /** Last servo-step wall time per eye (dt source). */
    const lastStepAt: Record<Eye, number> = { L: 0, R: 0 };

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

    function frameCenter(eye: Eye): Point2d {
      return { x: size[eye].width / 2, y: size[eye].height / 2 };
    }

    /** The eye's px→angle inverse Jacobian at its current gaze (jacobian.ts):
     *  the homography view keeps the fovea's magnification over the wide focal.
     *  Null (⇒ servo holds) without a calibrated wide intrinsic. */
    function jInvFor(eye: Eye): Mat2 | null {
      if (!triple || !triple.undistort) return null;
      const zoom = matchMagnification(triple.magnification[eye], 0, triple.zoomOverride);
      const { f } = deriveFoveaIntrinsics(triple.undistort, angle[eye], zoom);
      return eyeJInv({ focal: f });
    }

    // --- actuation --------------------------------------------------------
    // Each change of an eye's target goes to the planner once. Angles wait
    // for the triple's motion calibration; a reconnect or a new calibration
    // re-sends both targets.

    function aim(eye: Eye): void {
      if (motion?.aimable && !motion.follow(eye, target[eye])) reseed(eye);
    }

    /** Restarts the eye's angle from its modelled mirror pose, so a refused
     *  target does not wind the accumulator up. */
    function reseed(eye: Eye): void {
      const v = modelledVolts(motion?.lease.poseAt(hostNowNs()), eye);
      if (v && triple) angle[eye] = triple.conv.V2A[eye](v);
    }

    /** The eye's modelled mirror direction at a host time, in the planner's
     *  angles (the space `follow` takes); null outside the pose history. */
    function angleAt(eye: Eye, hostNs: bigint): Pos | null {
      const pose = motion?.lease.poseAt(hostNs);
      const angles = modelledAngles(pose, eye);
      if (angles) return { x: angles.x, y: angles.y };
      const v = modelledVolts(pose, eye);
      return v && triple ? triple.conv.V2A[eye](v) : null;
    }

    const servoStats: Record<Eye, ServoTelemetry> = { L: emptyServoStats(), R: emptyServoStats() };

    function refreshVolts(): void {
      const pose = motion?.lease.poseAt(hostNowNs());
      for (const eye of EYES) {
        const v = modelledVolts(pose, eye);
        if (v) volt[eye] = { x: v.x, y: v.y };
      }
    }

    // --- per-eye tracker result routing (reduceResult + SideHandlers) --------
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

    /** Stops servoing this eye. */
    function release(eye: Eye): void {
      armed[eye] = false;
      setTracking(eye, false);
    }

    function handlersFor(eye: Eye): SideHandlers {
      return {
        onTrack(center: Point2d, bbox: Rect, exposedNs: bigint) {
          lastCenter[eye] = center;
          setTracked(eye, { center, bbox, found: true });
          const jInv = jInvFor(eye);
          if (!jInv) {
            publishBlocked({ kind: "uncalibrated", detail: "wide intrinsic" });
            setTracking(eye, false);
            return;
          }
          const err: Point2d = {
            x: center.x - frameCenter(eye).x,
            y: center.y - frameCenter(eye).y,
          };
          const stats = servoStats[eye];
          stats.errorPx = err;
          stats.latencyMs = Number(hostNowNs() - exposedNs) / 1e6;
          // A frame stamped ahead of now would read the latest aim, not the
          // mirror it was exposed through.
          const atExposure = stats.latencyMs >= 0 ? angleAt(eye, exposedNs) : null;
          if (!atExposure) {
            stats.skipped++;
            setTracking(eye, true);
            return;
          }
          const t = now();
          const dt = lastStepAt[eye] > 0 ? (t - lastStepAt[eye]) / 1000 : 0;
          lastStepAt[eye] = t;
          const correction = applyJInv(err, jInv);
          stats.used++;
          stats.correctionRad = correction;
          angle[eye] = servoAim(servo[eye], angle[eye], atExposure, correction, dt);
          target[eye] = { angles: { ...angle[eye] } };
          aim(eye);
          clearEyeBlock(eye);
          setTracking(eye, true);
        },
        // No tracker `override()` path in split-tracking (drags are session
        // commands, not tracker overrides), so onDrag is never routed — but the
        // reducer contract requires it. Keep the overlay marker live if it fires.
        onDrag(center: Point2d) {
          lastCenter[eye] = center;
        },
        onLost() {
          release(eye); // its mirror holds the last target
          publishBlocked({ kind: "lost", eye });
          setTracked(eye, { center: lastCenter[eye], bbox: null, found: false });
        },
      };
    }

    /** Drive one tracker's async iteration into the reducer until it closes. */
    async function drainTracker(eye: Eye, tracker: KcfTracker): Promise<void> {
      const handlers = handlersFor(eye);
      try {
        for await (const r of tracker)
          misses[eye] = reduceResult(r, armed[eye], misses[eye], handlers);
      } catch {
        // iterator closed on release / teardown — normal exit
      }
    }

    /** (Re-)arm one eye's tracker on the FIXED frame-center tile with the
     *  current tile size, reset its servo, and engage its auto-follow gate.
     *  The seed center is ALWAYS frameCenter (the tile is drawn centered). */
    function armEye(eye: Eye): void {
      if (!tk[eye] || !size[eye].width || motion && !motion.steerable()) return;
      servo[eye].reset();
      misses[eye] = 0;
      lastStepAt[eye] = 0; // fresh dt on the next result
      lastCenter[eye] = frameCenter(eye); // keep onLost telemetry sane pre-first-result
      tk[eye]!.arm(tileRect(frameCenter(eye), s.state.tile, size[eye]));
      armed[eye] = true;
      setTracking(eye, true);
      clearEyeBlock(eye);
    }

    /** Runs the first of `types` that starts on both foveas and reads its
     *  results. When none does, the mirrors take the pads only. */
    function startTrackers(types: readonly TrackerType[]): void {
      if (!graph || !triple) return;
      runningTrackerType = null;
      let fault: string | null = null;
      for (const type of types) {
        try {
          graph.apply(splitTrackingGraph(triple, type));
          const started = { L: trackerOf(trackerNode(triple, "L")), R: trackerOf(trackerNode(triple, "R")) };
          for (const eye of EYES) void drainTracker(eye, tk[eye] = started[eye]);
          runningTrackerType = type;
          break;
        } catch (error) {
          fault ??= errorLine(error);
          report("split-tracking", `tracker ${type} did not start: ${errorLine(error)}`, "warning");
          graph.apply(splitTrackingGraph(triple, null));
        }
      }
      s.telemetry({ tracker_fault: runningTrackerType ? null : fault });
    }

    /** Hands both eyes to the other engine; an armed eye re-arms. A tracker
     *  being read cannot be replaced, so the old ones go first. */
    function swapTrackers(type: TrackerType): void {
      if (!graph || !triple || type === runningTrackerType) return;
      const before = runningTrackerType, wasArmed = { ...armed };
      graph.apply(splitTrackingGraph(triple, null));
      for (const eye of EYES) {
        tk[eye] = null;
        release(eye);
      }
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
      for (const eye of EYES) size[eye] = sizeOf(t.leases[eye].camera);
      s.telemetry({ size: { L: { ...size.L }, R: { ...size.R } } });
      graph = ownGraph(scope, "split-tracking");
      scope.defer(() => {
        graph = null;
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
          motionStatus.halted(on);
        },
      });
      scope.defer(() => {
        motion = null;
      });
      scope.defer(
        motion.lease.onFault((fault) => {
          if (fault.source === "actuation") return motionStatus.fault(fault);
          if (fault.lane) reseed(fault.lane);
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
          misses[eye] = 0;
          size[eye] = { width: 0, height: 0 };
          volt[eye] = { ...ORIGIN_POS };
          angle[eye] = { ...ORIGIN_POS };
          target[eye] = { volts: ORIGIN_POS };
          lastStepAt[eye] = 0;
          servo[eye].reset();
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
          for (const eye of EYES) servo[eye].setGains(gains);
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
          for (const eye of EYES) servo[eye].setGains(g as PidGains);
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
