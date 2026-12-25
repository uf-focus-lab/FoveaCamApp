// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Disparity-scope session — auto-vergence, SPLIT-NODE topology (thin
// main-thread coordinator: wires the graph, forwards final results).
// Behavior spec (topology, drag, freeze window, tracker, join, actuation,
// teardown): docs/spec/application/disparity-scope.md.

import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, useMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { activeController } from "@orchestrator/controller";
import { modelledVolts, type MotionLease } from "@orchestrator/motion-node";
import { errorLine } from "@lib/util/errors";
import { report } from "@orchestrator/diagnostics";
import { createTriggerSync, type PairExposureRequest } from "@orchestrator/trigger-sync";
import { readAnaglyphStyle, subscribeAnaglyphStyle } from "@orchestrator/anaglyph-style";
import { DEFAULT_ANAGLYPH_STYLE, type AnaglyphStyle } from "../../../docs/schema/anaglyph.js";
import { resolveBaseline } from "@lib/calibration-data";
import { ownGraph, type OwnedGraph } from "@orchestrator/graph";
import { sizeOf, type TrackerType } from "@orchestrator/graph-nodes";
import { captureAndRecord, openTriple } from "@orchestrator/triple-app";
import { ORIGIN_POS, radians, VOLT_TELEMETRY_INTERVAL_MS } from "@orchestrator/fovea-pipeline";
import { createVisionWorker, type VisionWorkerHandle } from "@orchestrator/vision-worker-host";
import { nodeId } from "@lib/orchestrator/graph-contract";
import {
  applyPidOverride,
  createPidNode,
  outputOf,
  type PidNodeHandle,
} from "@orchestrator/pid-node";
import type { VisionResult } from "@orchestrator/vision-worker-protocol";
import {
  disparity,
  DEFAULT_TUNING,
  VERGE_MIN_DISTANCE_MM,
  SHIFT_LIMIT_DEG,
  VSHIFT_LIMIT_DEG,
  type Tuning,
  type PidReadout,
} from "./contract";
import {
  recordTarget,
  stepVergence,
  targetAtEpoch,
  type ScopeProjection,
  type TargetSample,
  type VergenceControllers,
} from "@lib/vergence/vergence";
import { hostNowNs } from "@orchestrator/time-align";
import type { CompositeParams } from "@orchestrator/graph-nodes";
import type { TemplateMatchValues } from "@orchestrator/template-match-kernel";
import {
  consumeTracker,
  createDisparityTrackerFeed,
  TRACKER_STALL_DEADLINE_MS,
  trackerResultStale,
} from "./tracker-feed";
import { createMatchVergence } from "@lib/vergence/match-loop";
import { setMatchScales } from "@orchestrator/match-chain";
import { chainOf, COMPOSITE, disparityScopeGraph, IMM, MATCH, PID_NODE, stripPipe, tilePipe, trackerNode, widePipe } from "./graph";
import { matchStaleMsFor, pairEpochGateTrips } from "./trigger-sync";
import {
  AutotuneRun,
  type AutotuneStage,
  type DofErrors,
  type GainSet,
} from "./autotune";
import { EYES, steering, TRACK, type Pinhole } from "./steering";
import { makeMat } from "@lib/mat";
import { PID, PID2D } from "@lib/pid";
import { distanceToVerge, fixation, vergeToDistance, vergenceToDistance } from "@lib/stereo";
import { RECT, VEC } from "@lib/util/geometry";
import type { Point2d, Size } from "core/Geometry";
import type { Eye, Pos } from "@lib/eyes";
// Direct core import in a session — accepted precedent; PURE logic lives in
// tracker-feed.ts/vergence.ts so vitest never loads the native addon.
import {
  createImmPredictor,
  tracker as trackerOf,
  type ImmPredictor,
  type KcfTracker,
} from "core/Tracker";
import type { PortLink } from "../../../core/dist/types";
import { registerNativeProbe } from "@orchestrator/native-probes";

const ZERO: Point2d = { x: 0, y: 0 };
const now = () => performance.now();

const SHIFT_LIMIT = radians(SHIFT_LIMIT_DEG);
const VSHIFT_LIMIT = radians(VSHIFT_LIMIT_DEG);
const DT_MAX_FRAMES = 10;
const TRACKER_LOST_TOLERANCE = 10;
/** The IMM bricks' prediction stream has no consumer; run it at the floor. */
const IMM_PREDICTION_RATE_HZ = 60;

function cloneTuning(t: Tuning): Tuning {
  return {
    pan: [...t.pan],
    depth: [...t.depth],
    v_shift: [...t.v_shift],
    sensitivity: t.sensitivity,
    scale: t.scale,
    min_score: t.min_score,
    expand_x: t.expand_x,
    expand_y: t.expand_y,
    timeout: t.timeout,
  };
}

export default function disparityScopeSession(): ServerSession<typeof disparity> {
  return defineResourceSession("disparity-scope", disparity, (s) => {
    let triple: CalibratedTriple | null = null;

    /** This activation's stream graph (`./graph`). */
    let graph: OwnedGraph | null = null;
    const files = captureAndRecord("disparity-scope", s,
      "disparity-scope: raw stacks, no per-shot mirror pose (no wrap)", widePipe);
    let motion: MotionSession | null = null;
    const calibrated = () => motion?.calibrated ?? false;
    /** The two per-side template-match workers. */
    const workers: { L: VisionWorkerHandle | null; R: VisionWorkerHandle | null } = {
      L: null,
      R: null,
    };
    /** Configured anaglyph L/R color arrangement (app config `anaglyph_style`),
     *  read at activate + watched live. Default RC until the read resolves. */
    let anaglyphStyle: AnaglyphStyle = DEFAULT_ANAGLYPH_STYLE;
    /** Wide (C) frame dims — the crop/scale geometry base (read once on activate). */
    let wide: Size = { width: 0, height: 0 };
    /** Fovea (L/R) source frame dims — the NEEDLE scale base when the measured
     *  magnification wins (see `needleGeometry` + spec §needle-geometry). */
    let fovea: Size = { width: 0, height: 0 };
    /** Strip crop rect currently commanded (source/undistorted px). */
    /** Graph-visible PID node — holds the vergence controllers + override slot. */
    let pidNode: PidNodeHandle<PidReadout> | null = null;
    /** Per-eye native IMM bricks fed by the tracker; each `motion_out` feeds
     *  that eye's track while the tracker follows (spec §actuation). */
    const imm: Record<Eye, ImmPredictor | null> = { L: null, R: null };
    /** The wide camera's undistorted pinhole, the IMM direction map. */
    let pinhole: Pinhole | null = null;
    /** The IMM bricks drive the tracks (spec §actuation). */
    let followingNatively = false;
    /** The DOF state last sent to the planner. */
    let command: PidReadout = { verge: 0, panX: 0, panY: 0, v_shift: 0 };
    const motionStatus = createLeaseStatus("disparity-scope", fault => s.telemetry({ fault }));

    let windowStart = now();
    let lastStep = now();
    let status = "initializing";
    let lastGood: Point2d = ZERO;
    /** False until the first activation aims the scope; re-opening keeps the aim. */
    let aimedOnce = false;

    // --- chained tracker state (spec §tracker) ---
    /** Session-owned tracker thread on the C undistort chain. Engine is
     *  runtime-selectable (`state.tracker_type`), both drop-in. */
    let tk: KcfTracker | null = null;
    /** The tracker engine actually running; null when none started. */
    let runningTrackerType: TrackerType | null = null;
    /** A `tracker_type` change requested during a drag, DEFERRED to drag end. */
    let pendingTrackerType: TrackerType | null = null;
    /** Native kcf → imm measurement links — re-established on every swap. */
    let measureLinks: PortLink[] = [];
    /** JS-side auto-follow gate (native has NO disarm; ignore results until re-arm). */
    let trackerArmed = false;
    /** Found results currently flowing (drives `frozen()` + the bbox overlay). */
    let trackerActive = false;
    /** A pointer drag is in flight (down..up) — the tracker override is engaged. */
    let dragging = false;
    /** Last `overridden` telemetry sent (publish transitions only). */
    let overriddenTele = false;

    // The named DOF controllers (owned by the PID node once created). `pan` is a
    // PID2D (separate x/y integrators); `verge`/`v_shift` are scalar PIDs.
    // All in MEASUREMENT-derivative mode (spec §control-law): tracker
    // target motion must never kick kd; stepVergence supplies each DOF's
    // measurement point.
    const MEAS_D = { derivativeOn: "measurement" } as const;
    const pan = new PID2D({ x: MEAS_D, y: MEAS_D });
    const verge = new PID({
      limits: [0, distanceToVerge(VERGE_MIN_DISTANCE_MM, s.state.baseline)],
      ...MEAS_D,
    });
    const v_shift = new PID({ limits: [-VSHIFT_LIMIT, VSHIFT_LIMIT], ...MEAS_D });
    const controllers: VergenceControllers = { pan, verge, v_shift };

    const matchLoop = createMatchVergence({
      controllers: { pan, verge, v_shift },
      shiftLimitRad: SHIFT_LIMIT,
      geometry: () => ({ wide, fovea, magnification: triple?.magnification ?? null,
        zoomOverride: triple?.zoomOverride ?? null, knob: s.state.zoom }),
      tuning: () => s.state.tuning,
      now,
      staleMs: () => matchStaleMsFor(triggerSync.engaged, triggerSync.minIntervalMs),
      skewed: (a, b) => pairEpochGateTrips(triggerSync.engaged, triggerSync.minIntervalMs, a, b),
    });
    const syncGains = matchLoop.syncGains;
    syncGains(s.state.tuning);

    /** Auto-vergence is OFF (`timeout` at the slider-min `-1` sentinel, or a
     *  manual DOF write latched the hold — see `latchManualHold`): the
     *  control law never steps. Pointer drags and the manual sliders still
     *  steer — and a live tracker keeps FOLLOWING through the frozen/manual
     *  DOF values; only the CORRECTIONS stop. */
    function autoVergenceDisabled(): boolean {
      return s.state.tuning.timeout < 0 || windowStart === -Infinity;
    }

    function frozen(): boolean {
      if (autoVergenceDisabled()) return true;
      // Active tracker (armed OR found results flowing) suspends the convergence
      // timeout, always — spec §freeze-window.
      if (trackerArmed || trackerActive) return false;
      const t = s.state.tuning.timeout;
      const timeoutMs = t > 0 ? t : Infinity;
      return timeoutMs !== Infinity && now() - windowStart > timeoutMs;
    }

    // --- crop/scale geometry (spec §topology) ------------------------------
    // The session owns ALL sizing math; the match workers stay
    // geometry-free. Steering is reactive (applied on the producers' next frame).

    /** Re-steer both crops to the current target/zoom/expansion. */
    function steerCrops(): void {
      if (!graph || !triple) return;
      graph.setParams<"fovea">(tilePipe(triple), { rect: matchLoop.tileRect(s.state.target) });
      graph.setParams<"fovea">(stripPipe(triple), { rect: matchLoop.stripRect(s.state.target) });
    }

    /** Retune the strip and both needles to one px-per-wide-px scale. */
    function retuneScalers(): void {
      if (graph && triple) setMatchScales(graph, chainOf(triple), triple, matchLoop.scales());
    }

    /** The graph as the session aims it now, tracked by `tracker`. */
    const describe = (t: CalibratedTriple, tracker: TrackerType | null) => disparityScopeGraph(t, {
      strip: matchLoop.stripRect(s.state.target),
      tile: matchLoop.tileRect(s.state.target),
      scales: matchLoop.scales(),
      composite: compositeParamsFor(s.state.view),
    }, tracker);

    /** Composite params for a center view: `disparity` → difference, else
     *  anaglyph at the configured style. `style` always rides along — the native
     *  `setParams` REPLACES the whole spec, so a mode-only retune would clobber it. */
    function compositeParamsFor(view: string): CompositeParams {
      return {
        mode: view === "disparity" ? "difference" : "anaglyph",
        style: anaglyphStyle,
      };
    }

    /** Retune the composite brick from the selected view + current style. Only
     *  the two composite views retune; `sliced`/`sgbm` leave it parked. */
    function syncCompositeMode(view: string): void {
      if (view === "disparity" || view === "anaglyph")
        graph?.setParams<"composite">(COMPOSITE, compositeParamsFor(view));
    }

    // --- chained tracker: arm + result feed -------------------------

    /** Publish the `overridden` telemetry on TRANSITIONS only (the tracker
     *  re-affirms the flag every frame; the UI badge needs edges, not spam). */
    function publishOverridden(v: boolean): void {
      if (v === overriddenTele) return;
      overriddenTele = v;
      s.telemetry({ overridden: v });
    }

    /** (Re-)arm the chained tracker at `center` with the contract's KCF
     *  template size. Native clamps the ROI to the frame. */
    function armTracker(center: Point2d): void {
      if (!tk) return;
      tk.arm(
        RECT.fromCenter(center, {
          width: s.state.kernel.w,
          height: s.state.kernel.h,
        }),
      );
      trackerArmed = true;
      s.telemetry({ tracker_lost: false }); // (re-)armed — the latch cleared
    }

    /** Runs the first of `types` that starts on the wide picture and reads its
     *  results. When none does, the target follows the pointer only. */
    function startTracker(types: readonly TrackerType[]): void {
      if (!graph || !triple) return;
      tk = runningTrackerType = null;
      let fault: string | null = null;
      for (const type of types) {
        try {
          graph.apply(describe(triple, type));
          tk = trackerOf(trackerNode(triple));
          pipeMeasurements(tk);
          consumeWithHeartbeat(tk);
          runningTrackerType = type;
          break;
        } catch (error) {
          fault ??= errorLine(error);
          report("disparity-scope", `tracker ${type} did not start: ${errorLine(error)}`, "warning");
          releaseMeasureLinks();
          tk = null;
          graph.apply(describe(triple, null));
        }
      }
      s.telemetry({ tracker_fault: runningTrackerType ? null : fault });
    }

    function pipeMeasurements(tracker: KcfTracker): void {
      for (const eye of EYES) {
        const brick = imm[eye];
        if (brick) measureLinks.push(tracker.track_out.pipe(brick.measure_in));
      }
    }

    function releaseMeasureLinks(): void {
      for (const link of measureLinks.splice(0)) link.release();
    }

    /** HOT-SWAP the object-tracker engine mid-session (spec §tracker): re-arms iff
     *  armed, and stays on the running engine when the new one does not start. A
     *  tracker being read cannot be replaced, so the old one goes first. */
    function swapTracker(type: TrackerType): void {
      if (!graph || !triple || type === runningTrackerType) return;
      const before = runningTrackerType, wasArmed = trackerArmed || !before && s.state.tracker_enabled;
      trackerArmed = false;
      releaseMeasureLinks();
      graph.apply(describe(triple, null));
      trackerActive = false;
      syncFollow();
      startTracker(before ? [type, before] : [type]);
      if (runningTrackerType && runningTrackerType !== type) s.setState("tracker_type", runningTrackerType);
      if (wasArmed) armTracker(s.state.target);
    }

    // (spec §control-law): {t, target} ring in host steady-clock ns — the
    // trusted-time domain every pipe frame's deviceTimestamp is calibrated
    // into — appended at EVERY target write, so the join can resolve the
    // target AS OF a matched frame's capture epoch. 256 entries cover >1 s at
    // the combined tracker + pointer write rate; capture→match lag is ~100 ms.
    const TARGET_RING_CAP = 256;
    const targetRing: TargetSample[] = [];

    /** The ONE target write path: ring append + state write, so no
     *  `state.target` change can escape the capture-epoch history. */
    function writeTarget(p: Point2d): void {
      recordTarget(targetRing, { t: Number(hostNowNs()), target: p }, TARGET_RING_CAP);
      s.setState("target", p);
    }

    // Per-result routing off the tracker thread (spec §tracker; gating in
    // tracker-feed.ts).
    const trackerFeed = createDisparityTrackerFeed(
      {
        armed: () => trackerArmed,
        onDrag(center) {
          // Only the target moves here; the pointer handler and the match
          // step place the tracks.
          pidNode?.ingest("target"); // meter the kcf → pid target edge
          lastGood = center;
          writeTarget(center);
          steerCrops();
          publishOverridden(true);
        },
        onTrack(center, bbox) {
          pidNode?.ingest("target"); // meter the kcf → pid target edge (accepted rate)
          trackerActive = true;
          // Tracking = activity: keep the freeze window fresh — but NEVER
          // clear the manual-hold latch (a slider write freezes auto-vergence
          // while the tracker keeps following; tracker results must not
          // un-hold it).
          if (windowStart !== -Infinity) windowStart = now();
          lastGood = center;
          writeTarget(center);
          steerCrops();
          s.telemetry({ tracker_bbox: bbox });
          publishOverridden(false);
          syncFollow();
        },
        onLost() {
          markTrackerLost();
        },
      },
      TRACKER_LOST_TOLERANCE,
    );

    /** The ONE lost policy — the count-based `onLost` (delivered misses) and
     *  the stall WATCHDOG (nothing delivered at all) both land here (spec
     *  §tracker): release auto-follow, hold the last good target, restart the
     *  freeze window, latch `tracker_lost`, and pin the tracks to the held
     *  target so a dead source never keeps driving the mirrors. */
    function markTrackerLost(): void {
      trackerArmed = false;
      trackerActive = false;
      // Restart the freeze window — unless a manual hold is latched: a lost
      // tracker under "held" must stay held, not resume auto-stepping.
      if (windowStart !== -Infinity) windowStart = now();
      writeTarget(lastGood);
      s.telemetry({ tracker_bbox: null, tracker_lost: true });
      syncFollow();
    }

    /** AUTOTUNE-ONLY disengage: drop the auto-follow AND latch the hold by
     *  expiring the convergence window (`-Infinity` ⇒ `autoVergenceDisabled`,
     *  covering the `timeout=0` no-timeout mode a plain expiry can't). The tune
     *  experiments script the TARGET, so a live tracker would fight them —
     *  `tracker_enabled` flips OFF for real (the toggle must not read "on"
     *  while results are ignored). Manual DOF writes do NOT come here — they
     *  latch the hold via `latchManualHold` and keep the tracker following. */
    function disengageAutoVergence(): void {
      trackerArmed = false;
      trackerActive = false;
      windowStart = -Infinity;
      s.setState("tracker_enabled", false);
      s.telemetry({ tracker_bbox: null });
      syncFollow();
    }

    /** Manual DOF write (`setPid` slider drag) or the PAUSE button freezes
     *  auto-vergence IMMEDIATELY — even mid-track — WITHOUT touching the
     *  tracker: the hold latch stops PID
     *  stepping, while an armed tracker keeps updating the target and the
     *  foveas keep FOLLOWING it through the (now manual) DOF values —
     *  `controlStep`'s disabled branch. Cleared by: a pointer drag (its
     *  ticks restart the window), toggling the tracker off→on, the pause
     *  button's resume, or a `pidOverride` release. */
    function latchManualHold(): void {
      windowStart = -Infinity;
      publishPaused();
    }

    /** `vergence_paused` on TRANSITIONS only — the latch is written from many
     *  paths (slider writes, pause command, drag ticks, toggle re-arm), so
     *  the telemetry tick calls this as a catch-all and the direct latch
     *  paths call it for immediacy. */
    let lastPausedTele = false;
    function publishPaused(): void {
      const paused = windowStart === -Infinity;
      if (paused === lastPausedTele) return;
      lastPausedTele = paused;
      s.telemetry({ vergence_paused: paused });
    }

    // Watchdog state: stamped on EVERY delivered tracker result (found or
    // miss — delivery is what the count-based tolerance already covers);
    // checked on the telemetry cadence below.
    let lastTrackerResultAt = 0;

    /** The one consumer of a tracker's results; every delivery feeds the
     *  stall watchdog. */
    function consumeWithHeartbeat(tracker: KcfTracker): void {
      void consumeTracker(tracker, (r) => {
        lastTrackerResultAt = now();
        trackerFeed(r);
      });
    }

    // --- PID-node override slot (generic volts path ONLY) --------

    /** Mirror the server-authoritative override slot into contract state so the
     *  renderer's `usePidOverride` proxy reads `engaged`/`value` back. */
    function publishOverride(): void {
      s.setState(
        "pidOverride",
        pidNode
          ? { engaged: pidNode.override.engaged, value: pidNode.override.value }
          : { engaged: false, value: null },
      );
    }

    /** Resume the controllers at the released override's DOF values, so control
     *  continues from the pinned pose (velocity-form integrator = command). */
    function seedFromOverride(d: PidReadout): void {
      pan.x.value = d.panX;
      pan.y.value = d.panY;
      verge.value = d.verge;
      v_shift.value = d.v_shift;
    }

    // --- two-stage auto-tune (spec §autotune) ---
    // Session-driven, drawer-gated; experiments run on hardware. The run rides the
    // existing manual-hold machinery (normal stepping already held, feed-
    // forward down via `frozen()`), drives DOFs through the same controller
    // `.value` + follow-map push path the sliders use, and samples the SAME
    // match-join projections the loop consumes (`runControl` branches to
    // `autotuneStep` while a run is live — the normal path is untouched).
    let autotuneRun: AutotuneRun | null = null;
    /** Bumped on every run start AND the idle silent-discard — stale run
     *  callbacks (progress/finished after teardown) become no-ops. */
    let tuneEpoch = 0;
    let tuneT0 = 0;
    /** Sensitivity captured at run start: the tune clock's ms → loop-dt-unit
     *  factor (gains are defined against loop-dt; a mid-run slider write must
     *  not warp the clock or the derived Tu). */
    let tuneSensitivity = DEFAULT_TUNING.sensitivity;
    /** Restore-on-terminal snapshot (abort restores tuning + pose + target). */
    let preTune: {
      tuning: Tuning;
      pose: { panX: number; panY: number; verge: number; v_shift: number };
      target: Point2d;
    } | null = null;
    /** A user tuning write triggered the cancel — keep THEIR tuning, only
     *  resync the live controllers (see the `tuning` watch). */
    let tuneKeepTuning = false;

    const tuneNow = (): number => (now() - tuneT0) * tuneSensitivity;

    /** Per-DOF `setpoint − measurement` errors — the same decomposition
     *  `stepVergence` integrates (spec §control-law), lifted here so the tune
     *  observes exactly what the loop would. */
    function decomposeDofErrors(p: ScopeProjection): DofErrors | null {
      if (!triple || !triple.undistort) return null;
      const toAngle = (q: Point2d): Point2d => triple!.conv.P2A.C(q, false);
      const aL = toAngle(p.l);
      const aR = toAngle(p.r);
      const aT = toAngle(p.target);
      return {
        panX: (aT.x - aL.x + (aT.x - aR.x)) / 2,
        panY: (aT.y - aL.y + (aT.y - aR.y)) / 2,
        verge: aR.x - aL.x,
        v_shift: (aR.y - aL.y) / 2,
      };
    }

    function tuningWith(g: GainSet): Tuning {
      return {
        ...cloneTuning(s.state.tuning),
        pan: [...g.pan],
        depth: [...g.depth],
        v_shift: [...g.v_shift],
      };
    }

    function currentGainSet(): GainSet {
      const t = s.state.tuning;
      return { pan: [...t.pan], depth: [...t.depth], v_shift: [...t.v_shift] };
    }

    function autotuneRefusal(): string | null {
      if (!triple || !triple.undistort) return "no calibration";
      if (dragging) return "release the drag first";
      // An armed/enabled tracker is NOT a refusal: startAutotune's
      // disengageAutoVergence() turns it off honestly (toggle included) —
      // a tune click takes over the same way a slider write does.
      if (pidNode?.override.engaged) return "release the PID override first";
      return null;
    }

    function publishAutotuneRefusal(stage: AutotuneStage, message: string): void {
      s.telemetry({
        autotune: {
          phase: "failed",
          stage,
          dof: null,
          dofsDone: 0,
          cycles: 0,
          evals: 0,
          budget: 0,
          bestCost: null,
          baselineCost: null,
          message,
          gains: null,
        },
      });
    }

    /** Terminal handler (the run's `finished` hook): persist the resulting
     *  gains (done) or restore the pre-tune tuning (abort/failure), return to
     *  the HELD state at the pre-tune pose + target — the user resumes control
     *  explicitly. Server-side setState does NOT fire the `tuning` watch, so
     *  the controllers are re-synced explicitly on every path. */
    function finishAutotune(o: { phase: "done" | "failed" | "aborted"; gains: GainSet | null }): void {
      autotuneRun = null;
      if (o.phase === "done" && o.gains) {
        const next = tuningWith(o.gains);
        s.setState("tuning", next);
        syncGains(next);
      } else if (tuneKeepTuning) {
        syncGains(s.state.tuning); // drop candidate gains, keep the user's write
      } else if (preTune) {
        s.setState("tuning", preTune.tuning);
        syncGains(preTune.tuning);
      }
      if (preTune) {
        pan.x.value = preTune.pose.panX;
        pan.y.value = preTune.pose.panY;
        verge.value = preTune.pose.verge;
        v_shift.value = preTune.pose.v_shift;
        writeTarget(preTune.target);
        steerCrops();
      }
      preTune = null;
      status = "held"; // the disengage latch persists (windowStart -Infinity)
      if (!pidNode?.override.engaged) steer();
    }

    /** Abort a live run (user command, or any interaction that must win —
     *  drag, slider write, tracker re-enable). The reason carries the gains
     *  OUTCOME, so the status line never claims a restore that didn't happen
     *  (a tuning-write cancel keeps the USER's gains, not the pre-tune ones). */
    function cancelAutotune(reason: string, keepTuning = false): void {
      if (!autotuneRun) return;
      tuneKeepTuning = keepTuning;
      autotuneRun.abort(
        keepTuning
          ? `${reason} (your gains kept, pose restored)`
          : `${reason} (pre-tune gains restored)`,
      ); // → finished → finishAutotune
      tuneKeepTuning = false;
    }

    function startAutotune(stage: AutotuneStage): void {
      // SILENT while a run is live: a double-click's
      // second command must never overwrite the live progress record with a
      // "failed" one — that would re-enable the tune buttons and hide abort
      // while the mirrors are still wiggling.
      if (autotuneRun) return;
      const refusal = autotuneRefusal();
      if (refusal) {
        publishAutotuneRefusal(stage, refusal);
        return;
      }
      // Enter the manual-hold machinery: the latch keeps normal stepping out
      // while the run drives, and the IMM feed stays off (spec §freeze-window).
      disengageAutoVergence();
      status = "autotune";
      preTune = {
        tuning: cloneTuning(s.state.tuning),
        pose: {
          panX: pan.x.value,
          panY: pan.y.value,
          verge: verge.value,
          v_shift: v_shift.value,
        },
        target: { ...s.state.target },
      };
      tuneT0 = now();
      tuneSensitivity = s.state.tuning.sensitivity;
      const epoch = ++tuneEpoch;
      const baseTarget = { ...s.state.target };
      autotuneRun = new AutotuneRun(
        stage,
        {
          // DOF value setters clamp via each PID's integral limits — a relay
          // command can never leave the physical range (relay-tune clamps too).
          dof: {
            panX: {
              get: () => pan.x.value,
              set: (v) => {
                pan.x.value = v;
              },
              range: [-SHIFT_LIMIT, SHIFT_LIMIT],
            },
            panY: {
              get: () => pan.y.value,
              set: (v) => {
                pan.y.value = v;
              },
              range: [-SHIFT_LIMIT, SHIFT_LIMIT],
            },
            verge: {
              get: () => verge.value,
              set: (v) => {
                verge.value = v;
              },
              range: [verge.limits[0], verge.limits[1]],
            },
            v_shift: {
              get: () => v_shift.value,
              set: (v) => {
                v_shift.value = v;
              },
              range: [-VSHIFT_LIMIT, VSHIFT_LIMIT],
            },
          },
          applyGains: (g) => {
            if (epoch === tuneEpoch) syncGains(tuningWith(g)); // live, not persisted
          },
          setTargetOffset: (px) => {
            if (epoch !== tuneEpoch) return;
            writeTarget({ x: baseTarget.x + px, y: baseTarget.y });
            steerCrops();
          },
          progress: (p) => {
            if (epoch === tuneEpoch) s.telemetry({ autotune: p });
          },
          finished: (o) => {
            if (epoch === tuneEpoch) finishAutotune(o);
          },
        },
        { initialGains: currentGainSet(), startT: 0, seed: (Date.now() % 0xffff) | 1 },
      );
    }

    /** One tune control tick (replaces `controlStep` while a run is live):
     *  feed the run, then hold, take the relay's DOF command (the setPid
     *  path), or step the real law at the candidate gains (the CMA-ES eval
     *  window). Returns the DOF command. */
    function autotuneStep(projection: ScopeProjection): PidReadout {
      const run = autotuneRun!;
      status = "autotune";
      const errors = decomposeDofErrors(projection);
      if (!errors) return dofs();
      const minScore = s.state.tuning.min_score;
      const d = run.feed({
        t: tuneNow(),
        errors,
        scoreOk:
          projection.scores.l >= minScore && projection.scores.r >= minScore,
      });
      if (d.mode === "step" && triple) {
        const t = now();
        const dt = Math.min((t - lastStep) * tuneSensitivity, DT_MAX_FRAMES);
        stepVergence(
          projection,
          controllers,
          { P2A: triple.conv.P2A, A2V: triple.conv.A2V },
          { baseline: s.state.baseline, minScore },
          dt,
        );
        lastStep = t;
      }
      return dofs();
    }

    // --- per-side match results → the pid JOIN (spec §match-join) ----------


    function onMatch(side: Eye, r: VisionResult): void {
      const v = r.values as unknown as TemplateMatchValues;
      pidNode?.ingest(side === "L" ? "l" : "r"); // meter the match → pid edge
      // The correlation heatmap → this side's session frame channel.
      for (const f of r.frames)
        if (f.name === "match")
          s.frame(
            side === "L" ? "match_left" : "match_right",
            makeMat(new Uint8Array(f.buffer), [f.height, f.width], f.channels),
          );
      const { rect: rectFull } = matchLoop.lift(v);
      s.telemetry(
        side === "L"
          ? { match_left: { rect: rectFull, score: v.score } }
          : { match_right: { rect: rectFull, score: v.score } },
      );
      const joined = matchLoop.join(side, v);
      if (joined.kind === "skew") status = "pair skew";
      if (joined.kind === "stale") status = "match stale";
      if (joined.kind !== "pair") return;
      // Center-tile marker for the guide overlay (strip-local full-res px,
      // anchored to THIS strip frame's origin so it stays aligned mid-steer).
      s.telemetry({ match_center: { rect: matchLoop.tileRect(VEC.sub(s.state.target, v.origin)) } });
      runControl({
        l: joined.l,
        r: joined.r,
        // The error pairs the matched centers with the target as of the strip
        // frame's capture epoch (spec §control-law).
        target: targetAtEpoch(targetRing, v.deviceTimestamp, s.state.target),
        scores: joined.scores,
        overridden: dragging, // session-local (spec §drag)
      });
    }

    /** The vergence control law, run inside the PID node's control fn (invoked
     *  by `node.step` only when the generic override is NOT engaged). Returns
     *  the DOF command; a hold returns the DOFs untouched. A drag
     *  (`projection.overridden`) never steps (spec §drag). */
    function controlStep(projection: ScopeProjection): PidReadout {
      if (!triple || !triple.undistort) {
        status = "no calibration";
        return dofs();
      }
      if (projection.overridden) {
        windowStart = now(); // drag = activity
        status = "manual";
        return dofs();
      }
      if (autoVergenceDisabled()) {
        // Distinct from "frozen" (a timeout that a drag restarts) AND from the
        // transient drag "manual": the sentinel needs the Timeout slider
        // moved, the "held" latch a new drag / tracker re-enable. A following
        // tracker keeps driving the tracks through the held DOF values.
        const base = s.state.tuning.timeout < 0 ? "auto off" : "held";
        status = trackerActive ? `${base} · following` : base;
        return dofs();
      }
      if (frozen()) {
        status = "frozen";
        return dofs();
      }
      const t = now();
      const dt = Math.min((t - lastStep) * s.state.tuning.sensitivity, DT_MAX_FRAMES);
      const result = stepVergence(
        projection,
        controllers,
        { P2A: triple.conv.P2A, A2V: triple.conv.A2V },
        { baseline: s.state.baseline, minScore: s.state.tuning.min_score },
        dt,
      );
      if (!result) {
        status = "low score";
        return dofs();
      }
      lastStep = t;
      status = "tracking";
      return dofs();
    }

    function runControl(projection: ScopeProjection): void {
      if (!pidNode || motion?.halted) return;
      // A live auto-tune run consumes the projection instead of the normal
      // step (spec §autotune); a drag still wins (`overridden` → controlStep's
      // no-step branch — pointer-down already cancelled the run).
      const step =
        autotuneRun && !projection.overridden
          ? () => autotuneStep(projection)
          : () => controlStep(projection);
      const out = outputOf(pidNode.step(step));
      if (pidNode.override.engaged) status = "manual";
      steer(out);
    }

    // --- actuation (spec §actuation) -------------------------------------------
    // Each eye follows its own track. While the tracker follows, the IMM
    // bricks feed the tracks natively at tracker rate and the PID only
    // re-parameterizes them; otherwise the session places both tracks on the
    // target ray. Nothing runs per tick in JS.

    function dofs(): PidReadout {
      return { verge: verge.value, panX: pan.value.x, panY: pan.value.y, v_shift: v_shift.value };
    }

    function runMotion(action: string, fn: (lease: MotionLease) => void): boolean {
      const l = motion?.lease;
      return !!l && motionStatus.run(action, () => fn(l));
    }

    /** Both tracks on the target ray at the DOF geometry, at rest. */
    function placeTracks(d: PidReadout): void {
      if (!calibrated() || !triple?.undistort) return;
      const g = steering(d, s.state.baseline);
      const ray = triple.conv.P2A.C(s.state.target, false);
      const atNs = hostNowNs();
      runMotion("Track", (l) => {
        for (const eye of EYES)
          l.setTrack(TRACK[eye], { direction: VEC.add(ray, g.offset[eye]), ...fixation(g.distanceMm), atNs });
      });
    }

    /** Send the DOF command: to the IMM bricks always, to the tracks
     *  directly unless the bricks drive them. */
    function steer(d: PidReadout = dofs()): void {
      command = d;
      const g = steering(d, s.state.baseline);
      for (const eye of EYES) imm[eye]?.setParams({ offset: g.offset[eye], distanceMm: g.distanceMm });
      if (!followingNatively) placeTracks(d);
      if (aimed && !following) follow();
    }

    /** The IMM bricks drive the tracks only while the tracker follows, with
     *  no drag and no pinned override (spec §actuation). */
    function syncFollow(): void {
      const want =
        trackerActive && !dragging && !(pidNode?.override.engaged ?? false) && calibrated() && pinhole !== null;
      if (want === followingNatively) return;
      followingNatively = want;
      for (const eye of EYES) imm[eye]?.setParams({ frame: want ? pinhole : null });
      if (!want) placeTracks(command);
    }

    /** The lanes were told to follow their tracks, and whether they took it. */
    let aimed = false;
    let following = false;

    function follow(): boolean {
      following = !!motion?.steerable() && runMotion("Follow", (l) => {
        for (const eye of EYES) l.follow(eye, { track: TRACK[eye] });
      });
      return following;
    }

    /** Point each lane at its track; again after a reconnect. A follow refused
     *  with the drivers off is checked against the resting profile's range:
     *  it is tried again once they are on, and on every steer after that. */
    function aim(): void {
      syncFollow();
      placeTracks(command);
      aimed = true;
      const l = motion?.lease;
      if (follow() || !l) return;
      void l.energize().then(() => { if (motion?.lease === l && !following) follow(); }, () => {});
    }

    /** Pose telemetry from the planner's modelled mirror. */
    function publishPose(): void {
      const pose = motion?.lease.poseAt(hostNowNs());
      const side = (p: typeof pose, eye: Eye): Pos => {
        const v = modelledVolts(p, eye);
        return v ? { x: v.x, y: v.y } : { ...ORIGIN_POS };
      };
      const volt = { L: side(pose, "L"), R: side(pose, "R") };
      const conv = triple?.conv;
      const vergence = conv ? conv.V2A.L(volt.L).x - conv.V2A.R(volt.R).x : 0;
      // A2P.C throws on an uncalibrated wide camera (spec §teardown).
      const PX = (eye: Eye): Point2d =>
        triple?.undistort ? triple.conv.A2P.C(triple.conv.V2A[eye](volt[eye]), false) : ZERO;
      s.telemetry({
        volt,
        vergence,
        realized_distance: vergenceToDistance(vergence, s.state.baseline / 1000),
        commanded_distance: vergeToDistance(command.verge, s.state.baseline),
        L_PX: PX("L"),
        R_PX: PX("R"),
        status,
        pids: dofs(),
      });
    }

    function exposePairs(request: PairExposureRequest): () => void {
      const held = motion?.lease;
      if (!held) return () => {};
      let id: number | null = null;
      runMotion("Exposure", (l) => {
        id = l.expose({
          cameras: request.cameras,
          pulseUs: request.pulseUs,
          afterSettleUs: request.settleUs,
          everyUs: Math.max(1, request.minIntervalMs) * 1000,
        });
      });
      return () => {
        if (id !== null) held.cancelExposure(id);
      };
    }

    const triggerSync = createTriggerSync({
      triple: () => triple,
      controller: activeController,
      motion: () => motion?.lease ?? null,
      expose: exposePairs,
      poseReady: () => calibrated() && !motion?.halted,
      intent: () => s.state.trigger_sync,
      now,
      publish: patch => s.telemetry(patch),
    });

    // --- lifecycle --------------------------------------------------------

    async function activateSession(scope: ResourceScope): Promise<void> {
      // Reset the activity/control clocks per activation (spec §freeze-window:
      // session-creation clocks left a late re-entry frozen before frame one).
      windowStart = now();
      lastStep = now();
      matchLoop.reset();
      triggerSync.setActive(true);

      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "pipeline", label: "Building vision pipeline" },
        { id: "tracker", label: "Starting tracker" },
        { id: "controller", label: "Wiring controllers" },
      ]);
      // Every await precedes the first resource, so a cancellation never strands
      // a half-built graph.
      const style = await readAnaglyphStyle();
      if (scope.cancelled) return;
      monitor.start("lease");
      const t = await openTriple(scope, s); // drains LAST
      if (!t) return; // frozen at "Leasing cameras" — honest (contention/fail)
      monitor.done("lease");
      triple = t;
      scope.defer(() => {
        triple = null;
      });

      // Per-triple baseline: `baseline_mm`, else 200 (`resolveBaseline`). Activate-time only
      // (a Settings edit applies on the next start). Set state (renderer slider)
      // AND the verge limit directly (the `baseline` watch may not fire on a
      // server-side write).
      const resolvedBaseline = resolveBaseline(t.baselineMm);
      s.setState("baseline", resolvedBaseline);
      // setLimits, NOT `.limits =` — the integral clamp aliases the construction
      // array, so a bare replace leaves the command clamped to 200 mm (spec §teardown).
      verge.setLimits([0, distanceToVerge(VERGE_MIN_DISTANCE_MM, resolvedBaseline)]);

      monitor.start("pipeline");
      wide = sizeOf(t.leases.C.camera);
      // The needle scale base; L and R share a resolution (spec §needle-geometry).
      fovea = sizeOf(t.leases.L.camera);
      s.telemetry({ size: { ...wide } });

      // The first open aims at the centre of the wide frame. The write also seeds
      // the capture-epoch ring, before any frame can be matched.
      targetRing.length = 0;
      lastGood = aimedOnce ? s.state.target : { x: wide.width / 2, y: wide.height / 2 };
      writeTarget(lastGood);
      aimedOnce = true;

      anaglyphStyle = style;
      graph = ownGraph(scope, "disparity-scope");
      scope.defer(() => {
        graph = null;
      });
      graph.apply(describe(t, null));
      scope.defer(
        subscribeAnaglyphStyle((style) => {
          anaglyphStyle = style;
          syncCompositeMode(s.state.view); // live retune iff a composite view is up
        }, anaglyphStyle),
      );
      monitor.done("pipeline");

      monitor.start("tracker");
      // One IMM brick per eye, both fed by the tracker over native port links; each
      // brick's `motion_out` feeds that eye's track (spec §actuation). Only the
      // tracks are consumed, so predictions run at the slowest rate.
      for (const eye of EYES) {
        const brick = createImmPredictor({ rateHz: IMM_PREDICTION_RATE_HZ, name: IMM[eye] });
        imm[eye] = brick;
        scope.defer(() => {
          brick.release();
          imm[eye] = null;
        });
        scope.defer(registerNativeProbe(() => ({ [IMM[eye]]: brick.probe() })));
      }
      scope.defer(() => {
        releaseMeasureLinks();
        tk = runningTrackerType = null;
        trackerArmed = trackerActive = false;
      });
      startTracker([s.state.tracker_type]);
      monitor.done("tracker");

      monitor.start("controller");
      // Two generic match workers (meterName = node id → per-side self-meter on
      // each node badge). The correlation heatmap is a Debugger-only DIAGNOSTIC:
      // start emitHeatmap OFF and gate it on real frame interest — computing it
      // every tick with no debugger open is wasted work.
      const HEATMAP_FRAMES = ["match_left", "match_right"] as const;
      let heatmapEmitting = false;
      const syncHeatmapInterest = (): void => {
        const want = HEATMAP_FRAMES.some((f) => s.frameInterested(f));
        if (want === heatmapEmitting) return;
        heatmapEmitting = want;
        workers.L?.sendParams({ emitHeatmap: want });
        workers.R?.sendParams({ emitHeatmap: want });
      };
      for (const side of ["L", "R"] as const) {
        workers[side] = createVisionWorker(
          {
            pipes: graph.inputsOf(MATCH[side], (input) => workers[side]?.setInput(input)),
            params: { kind: "template-match", emitHeatmap: false },
            meterName: MATCH[side],
          },
          (r) => onMatch(side, r),
        );
        scope.defer(() => {
          workers[side]?.terminate();
          workers[side] = null;
        });
      }
      scope.defer(s.onFrameInterestChange(syncHeatmapInterest));
      syncHeatmapInterest(); // a debugger already open declared interest early
      // The PID node — the app-specific JOIN (spec §match-join): match L/R + the
      // tracker's RAW target converge here, producing the DOF command at the
      // pair rate. `createPidNode` owns its own graph registration.
      pidNode = createPidNode<PidReadout>({
        id: PID_NODE,
        kind: "pid",
        inputs: [
          { from: MATCH.L, port: "l" },
          { from: MATCH.R, port: "r" },
          // kcf → pid: pid reads RAW tracker results, not imm predictions (spec §actuation).
          { from: trackerNode(t), port: "target" },
        ],
        outputs: [{ to: nodeId.controller(), port: "pid" }],
        controllers: { pan, verge, v_shift },
        seed: seedFromOverride,
      });
      scope.defer(() => {
        pidNode?.dispose();
        pidNode = null;
      });

      // The motion lease (spec §actuation): each IMM brick feeds its eye's
      // track natively; the lanes follow the tracks once the triple's
      // steering calibration has landed.
      if (t.undistort) {
        const { focal, center } = t.undistort;
        pinhole = { fx: focal.x, fy: focal.y, cx: center.x, cy: center.y };
      }
      motion = useMotionLease(scope, {
        owner: "disparity-scope",
        triple: t,
        poseLinks: { L: nodeId.undistort(t.leases.L.camera.serial), R: nodeId.undistort(t.leases.R.camera.serial) },
        aim,
        adjust: (c) => ({ ...c, geometry: { ...c.geometry, baselineMm: s.state.baseline } }),
        halted: (on) => {
          if (on) {
            following = false;
            cancelAutotune("mirror output off");
          }
          motionStatus.halted(on);
        },
      });
      scope.defer(() => {
        motion = null;
        aimed = following = followingNatively = false;
      });
      const lease = motion.lease;
      scope.defer(lease.onFault(f => motionStatus.fault(f)));
      for (const eye of EYES) {
        const brick = imm[eye];
        if (brick) lease.attachTrackSource(TRACK[eye], brick);
      }
      steer();

      // The telemetry and retry tick.
      {
        const timer = setInterval(() => {
          // Catch-all for latch transitions that happen off the direct paths
          // (a drag tick restarting the window, toggle re-arm, activation).
          publishPaused();
          // Stall watchdog: while auto-follow is live, NO delivered result
          // within the deadline ⇒ the source is stalled — same policy as the
          // count-based lost tolerance. The status names the distinct cause
          // for the operator.
          if (
            trackerActive &&
            lastTrackerResultAt > 0 &&
            trackerResultStale(now() - lastTrackerResultAt, TRACKER_STALL_DEADLINE_MS)
          ) {
            markTrackerLost();
            status = "tracker stalled";
          }
          // Auto-tune starvation watchdog (spec §autotune): the run only
          // advances on delivered match pairs — a dead feed must FAIL the
          // tune closed (restore + held) instead of wedging it forever.
          // A failure, not an abort: "aborted" means user action everywhere.
          if (autotuneRun && autotuneRun.starved(tuneNow()))
            autotuneRun.fail("no match samples (match feed stalled; pre-tune gains restored)");
          // Trigger-sync (spec §trigger-sync): the latched intent retries
          // engagement on this tick; once engaged, the achieved-rate readout
          // publishes at the same throttle.
          triggerSync.tick();
          publishPose();
        }, VOLT_TELEMETRY_INTERVAL_MS);
        scope.defer(() => clearInterval(timer));
      }
      // Auto-follow was left on: arm the fresh tracker at the current target.
      if (s.state.tracker_enabled) armTracker(s.state.target);

      files.attach(scope, t);

      // The camera leases must still be live when trigger-sync returns them to
      // free-run, and nothing re-engages it once it is off (spec §trigger-sync).
      scope.defer(async () => {
        discardAutotune();
        triggerSync.setActive(false);
        await triggerSync.stop();
      });
      // Surface the measured magnification + per-triple zoom override (both
      // null-able, constant per activation) so the UI names the actual match scale.
      s.telemetry({
        ready: true,
        // `ready` alone is NOT a calibration signal — an uncalibrated triple
        // completes setup on the convert fallback (control holds "no
        // calibration"). Auto-tune gates on THIS instead.
        calibrated: !!t.undistort,
        match_magnification: matchLoop.measuredZoom(),
        zoom_override: t.zoomOverride ?? null,
      });
      monitor.done("controller");
      monitor.complete(); // spin-up finished — clear the overlay
    }

    /** The app closes mid-tune (spec §autotune): no restore and no push, but no
     *  candidate gains in the next activation either. */
    function discardAutotune(): void {
      if (!autotuneRun) return;
      tuneEpoch++; // stale run callbacks become no-ops
      autotuneRun = null;
      preTune = null;
      syncGains(s.state.tuning);
    }

    /** After the drain: the next activation starts clean. */
    function idleSession(): void {
      triggerSync.setActive(false);
      pinhole = null;
      command = { verge: 0, panX: 0, panY: 0, v_shift: 0 };
      motionStatus.set(null);
      matchLoop.reset(); // fresh workers restart their seq counters
      targetRing.length = 0; // re-seeded on the next activate
      dragging = false;
      overriddenTele = false;
      pendingTrackerType = null;
      publishOverride(); // pidNode is now null → released state
      status = "initializing";
      wide = { width: 0, height: 0 };
      fovea = { width: 0, height: 0 };
      // The transition latches must reset with the telemetry, or an identical
      // value after re-activation would be suppressed forever.

      lastPausedTele = false;
      s.resetTelemetry([
        "ready",
        "tracker_fault",
        "calibrated",
        "status",
        "tracker_bbox",
        "match_magnification",
        "zoom_override",
        "overridden",
        "autotune",
        "trigger",
        "trigger_blocked",
        "vergence_paused",
        "fault",
      ]);
    }

    return {
      commands: {
        async pointer({ p, buttons: _buttons, phase }) {
          // Drag = parallel follow (spec §drag): down/move engage the tracker
          // override AND directly drive the foveas to the cursor ray.
          if (phase !== "up") {
            if (phase === "down") {
              cancelAutotune("drag started"); // user interaction wins
              dragging = true;
              trackerActive = false;
              s.telemetry({ tracker_bbox: null });
              // Drag start RESETS the controllers → both eyes on the raw cursor
              // ray, parallel; all-zero state keeps the release continuous (spec §drag).
              pan.reset();
              verge.reset();
              v_shift.reset();
            }
            tk?.override(p);
            // Steer synchronously (don't wait one tracker frame).
            lastGood = p;
            writeTarget(p);
            steerCrops();
            publishOverridden(true);
            status = "manual";
            windowStart = now(); // `dragging` reaches the join one tick late
            syncFollow();
            if (!pidNode?.override.engaged) steer();
          } else {
            dragging = false;
            windowStart = now(); // drag end restarts the convergence window
            publishOverridden(false);
            if (tk) {
              // releaseOverride RE-ARMS the tracker at the drag end; the PID
              // resumes with no seed (controllers held through the follow; spec §drag).
              tk.releaseOverride();
              trackerArmed = s.state.tracker_enabled;
              trackerActive = false;
            }
            syncFollow();
            // Apply a swap DEFERRED during the drag (spec §tracker) — re-arms at
            // the settled target now that `trackerArmed` reflects the post-drag gate.
            if (pendingTrackerType) {
              swapTracker(pendingTrackerType);
            }
            pendingTrackerType = null;
          }
        },
        async resetTuning() {
          cancelAutotune("tuning reset", true);
          s.setState("tuning", cloneTuning(DEFAULT_TUNING));
        },
        async reset_vergence() {
          cancelAutotune("vergence reset");
          pan.reset();
          verge.reset();
          v_shift.reset();
          if (!pidNode?.override.engaged) steer();
        },
        async setPid({ dof, value }) {
          // Bidirectional slider write: latch the hold FIRST (even mid-track),
          // so the next match pair can't fight the
          // manual value, then apply + actuate from the new DOF state. The
          // tracker stays armed: the foveas keep following its target
          // through the manual DOF values (controlStep's disabled branch).
          cancelAutotune("manual DOF write"); // slider takeover wins
          latchManualHold();
          switch (dof) {
            case "verge":
              verge.value = value;
              break;
            case "v_shift":
              v_shift.value = value;
              break;
            case "panX":
              pan.x.value = value;
              break;
            case "panY":
              pan.y.value = value;
              break;
          }
          status = "held";
          // The held DOF state is the command; a pinned override outranks it.
          if (!pidNode?.override.engaged) steer();
        },
        /** PAUSE = the slider-write takeover without a value change (spec
         *  §freeze-window): latch the hold — a live tracker keeps following.
         *  RESUME clears the latch only (the Timeout -1 sentinel is the
         *  slider's to clear). */
        async pauseVergence(pause) {
          if (pause) {
            cancelAutotune("paused"); // manual takeover wins, like setPid
            latchManualHold();
            status = "held";
          } else if (windowStart === -Infinity) {
            // A live tune also holds this latch — resume is a takeover and
            // must cancel it (restore) before un-latching, or the run would
            // suddenly fight the resumed auto-stepping.
            cancelAutotune("resumed");
            windowStart = now(); // the tracker-toggle re-engage semantics
            motion?.steerable();
            publishPaused();
          }
        },
        // Two-stage auto-tune (spec §autotune): relay per DOF, optionally
        // followed by the CMA-ES joint polish. Drawer-gated, never automatic;
        // runs on hardware.
        async autotune({ stage }) {
          startAutotune(stage);
        },
        async autotuneAbort() {
          cancelAutotune("stopped by user");
        },
        async pidOverride(command) {
          if (!pidNode) return;
          const state = applyPidOverride(pidNode.override, command);
          if (state.engaged && state.value) {
            status = "manual";
            steer(state.value);
          } else if (!state.engaged) {
            windowStart = now(); // released → restart freeze window
          }
          s.setState("pidOverride", state);
          syncFollow();
        },
        ...files.commands,
      },
      watch: {
        tuning(t) {
          // A client gain write mid-run cancels the tune but KEEPS the user's
          // tuning (only the live controllers resync; spec §autotune).
          cancelAutotune("tuning changed", true);
          syncGains(t);
          // Expansion re-shapes the strip crop; scale retunes the scalers.
          steerCrops();
          retuneScalers();
        },
        baseline(v) {
          // setLimits (not `.limits =`) — see the activate-time note.
          verge.setLimits([0, distanceToVerge(VERGE_MIN_DISTANCE_MM, v)]);
        },
        zoom() {
          // Zoom re-shapes both crops AND the tile/strip scale geometry.
          steerCrops();
          retuneScalers();
        },
        // `view` drives the composite brick's MODE server-side (spec §topology):
        // disparity → difference, anaglyph → anaglyph; sliced/sgbm leave it parked.
        view(v) {
          syncCompositeMode(v);
        },
        kernel() {
          // Re-arm live at the current target so the template size takes effect
          // immediately (a drag's release re-arms anyway).
          if (trackerArmed && !dragging) armTracker(s.state.target);
        },
        tracker_enabled(on) {
          if (!on) {
            trackerArmed = false; // JS gate: results ignored (no native disarm)
            trackerActive = false;
            s.telemetry({ tracker_bbox: null });
            syncFollow();
          } else if (!dragging) {
            cancelAutotune("tracker re-enabled"); // restore before re-arming
            // Toggling the tracker back on HANDS CONTROL BACK: clear the
            // manual-hold latch here — onTrack deliberately preserves it
            // so this is the explicit re-engage path.
            windowStart = now();
            motion?.steerable();
            armTracker(s.state.target);
          }
          // While dragging, the pointer-up releaseOverride re-arms.
        },
        // HOT-SWAP the tracker engine (spec §tracker) — immediate, or DEFERRED to
        // drag end during a gesture. Pre-activate writes just sit in state.
        // Trigger-sync INTENT (spec §trigger-sync): on → engage now if
        // preconditions permit (else `trigger_blocked` + the retry tick);
        // off → back to free-run.
        trigger_sync(on) {
          void triggerSync.setIntent(on);
        },
        tracker_type(type) {
          if (!graph) return; // idle — activate will read state
          if (type === runningTrackerType) {
            pendingTrackerType = null; // a stray re-select of the live type
            return;
          }
          if (dragging) {
            pendingTrackerType = type; // apply on pointer-up
            return;
          }
          swapTracker(type);
        },
      },
      activate: activateSession,
      idle: idleSession,
      busy() {
        return files.busy();
      },
    };
  });
}
