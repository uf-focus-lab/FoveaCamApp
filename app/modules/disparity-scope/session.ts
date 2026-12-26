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
import { resolveBaseline } from "@lib/calibration-data";
import { ownGraph, type OwnedGraph } from "@orchestrator/graph";
import { sizeOf, type TrackerType } from "@orchestrator/graph-nodes";
import { captureAndRecord, openTriple } from "@orchestrator/triple-app";
import { ORIGIN_POS, radians, VOLT_TELEMETRY_INTERVAL_MS } from "@orchestrator/fovea-pipeline";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { applyPidOverride, createOverrideSlot } from "@orchestrator/pid-override";
import {
  disparity,
  DEFAULT_TUNING,
  VERGE_MIN_DISTANCE_MM,
  SHIFT_LIMIT_DEG,
  VSHIFT_LIMIT_DEG,
  type Tuning,
  type PidReadout,
} from "./contract";
import { hostNowNs } from "@orchestrator/time-align";
import { LOCK_STALE_MS, lockOf, type VergenceLock } from "@lib/vergence/lock";
import { createMatchGeometry } from "@lib/vergence/match-loop";
import { setMatchScales } from "@orchestrator/match-chain";
import { chainOf, disparityScopeGraph, MATCH, MIRROR, stripPipe, tilePipe, trackerNode, VERGENCE, widePipe, type CropParams, type VergenceParams } from "./graph";
import { matchStaleMsFor, pairWindowNs } from "./trigger-sync";
import {
  AutotuneRun,
  type AutotuneStage,
  type AutotuneHooks,
  type GainSet,
} from "./autotune";
import { clampDof, EYES, pick, trackerResultStale, ZERO_DOF } from "./steering";
import { restTracks, TRACK } from "@orchestrator/vergence-tracks";
import { distanceToVerge, vergeToDistance, vergenceToDistance } from "@lib/stereo";
import { RECT, VEC } from "@lib/util/geometry";
import type { Point2d, Rect, Size } from "core/Geometry";
import type { Eye, Pos } from "@lib/eyes";
import { tracker as trackerOf, type KcfTracker, type MatchResult, type VergenceResult } from "core/Tracker";

const ZERO: Point2d = { x: 0, y: 0 };
const now = () => performance.now();

const SHIFT_LIMIT = radians(SHIFT_LIMIT_DEG);
const VSHIFT_LIMIT = radians(VSHIFT_LIMIT_DEG);
const DT_MAX_FRAMES = 10;

function cloneTuning(t: Tuning): Tuning {
  return { ...t };
}

/** An error counts as less only by this much, so that noise is no progress. */
const CONVERGING = 0.95;

export default function disparityScopeSession(): ServerSession<typeof disparity> {
  return defineResourceSession("disparity-scope", disparity, (s) => {
    let triple: CalibratedTriple | null = null;

    /** This activation's stream graph (`./graph`). */
    let graph: OwnedGraph | null = null;
    const files = captureAndRecord("disparity-scope", s,
      "disparity-scope: raw stacks, no per-shot mirror pose (no wrap)", widePipe);
    let motion: MotionSession | null = null;
    const calibrated = () => motion?.calibrated ?? false;
    /** A window shows the match scores. */
    let heatmap = false;
    /** Wide (C) frame dims — the crop/scale geometry base (read once on activate). */
    let wide: Size = { width: 0, height: 0 };
    /** Fovea (L/R) source frame dims — the NEEDLE scale base when the measured
     *  magnification wins (see `needleGeometry` + spec §needle-geometry). */
    let fovea: Size = { width: 0, height: 0 };
    /** The generic override's value while a client pins the DOFs. */
    let override = createOverrideSlot<PidReadout>();
    /** What the `vergence` node holds, as far as this side knows. */
    let dof: PidReadout = ZERO_DOF;
    /** The operator's last write, which the node takes once per `n`. */
    let write: NonNullable<VergenceParams["set"]> = { n: 0 };
    /** The vergence params last sent. */
    let sent = "", steered = 0;
    const motionStatus = createLeaseStatus("disparity-scope", fault => s.telemetry({ fault }));

    let windowStart = now();
    let status = "initializing";
    let lock: VergenceLock | null = null, repeating = false, lastPairAt = 0;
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
    /** The eyes take the tracker's object until it is lost. */
    let trackerArmed = false;
    /** Counts the arms: the node looks for the object anew with each. */
    let armRun = 0;
    /** Found results currently flowing (drives `frozen()` + the bbox overlay). */
    let trackerActive = false;
    /** A pointer drag is in flight (down..up) — the tracker override is engaged. */
    let dragging = false;
    /** Last `overridden` telemetry sent (publish transitions only). */
    let overriddenTele = false;

    const matchLoop = createMatchGeometry({
      geometry: () => ({ wide, fovea, magnification: triple?.magnification ?? null,
        zoomOverride: triple?.zoomOverride ?? null, knob: s.state.zoom }),
      tuning: () => s.state.tuning,
    });

    const limits = () => ({
      pan: SHIFT_LIMIT,
      verge: distanceToVerge(VERGE_MIN_DISTANCE_MM, s.state.baseline),
      v_shift: VSHIFT_LIMIT,
    });

    /** Gains a tune tries out, and whether it wants the law to step. */
    let trial: { gains: GainSet | null; step: boolean } | null = null;

    function vergenceParams(): VergenceParams {
      const { undistort } = triple!, { sensitivity, min_score } = s.state.tuning;
      const gains = trial?.gains ?? s.state.tuning;
      return {
        scale: matchLoop.stripScale,
        lens: undistort ? { focal: { ...undistort.focal }, center: { ...undistort.center } } : undefined,
        baselineMm: s.state.baseline,
        gains: { pan: gains.pan, verge: gains.depth, v_shift: gains.v_shift },
        limits: limits(),
        sensitivity,
        maxStep: DT_MAX_FRAMES,
        minScore: min_score,
        hold: dragging || override.engaged || (trial ? !trial.step : frozen()),
        follow: followRun(),
        set: write,
        partnerMs: matchStaleMsFor(triggerSync.engaged, triggerSync.minIntervalMs),
        skewMs: triggerSync.engaged && triggerSync.minIntervalMs !== null
          ? pairWindowNs(triggerSync.minIntervalMs) / 1e6 : undefined,
      };
    }

    /** Tells the node what changed. */
    function syncVergence(): void {
      if (!graph || !triple) return;
      const params = vergenceParams(), next = JSON.stringify(params);
      if (next === sent) return;
      sent = next;
      graph.setParams<"vergence">(VERGENCE, params);
      if (params.follow === steered) return;
      steered = params.follow!;
      steerCrops();
    }

    /** An operator's write: the eyes go there at once, standing still. */
    /** The Verge the operator wrote last, null after a reset. */
    let operatorVerge: number | null = null;
    function command(change: { point?: Point2d; dof?: Partial<PidReadout> }): void {
      if (change.dof) dof = clampDof({ ...dof, ...change.dof }, limits());
      write = { n: write.n + 1, point: change.point, dof: change.dof && pick(dof, Object.keys(change.dof) as (keyof PidReadout)[]) };
      syncVergence();
      if (aimed && !following) follow();
    }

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

    /** The run whose tracked object the law and the crops follow, 0 = the target alone. */
    const followRun = () => trackerArmed && !dragging ? armRun : 0;
    const cropAt = (rect: Rect, size: Size): CropParams =>
      ({ rect, track: followRun() ? { follow: followRun(), ...size } : undefined });
    const crops = () => ({
      strip: cropAt(matchLoop.stripRect(s.state.target), matchLoop.stripSize()),
      tile: cropAt(matchLoop.tileRect(s.state.target), matchLoop.tileSize()),
    });

    /** Re-steer both crops to the current target/zoom/expansion. */
    function steerCrops(): void {
      if (!graph || !triple) return;
      const { strip, tile } = crops();
      graph.setParams<"fovea">(tilePipe(triple), tile);
      graph.setParams<"fovea">(stripPipe(triple), strip);
    }

    /** Retune the strip and both needles to one px-per-wide-px scale. */
    function retuneScalers(): void {
      if (graph && triple) setMatchScales(graph, chainOf(triple), triple, matchLoop.scales());
      syncVergence();
    }

    /** The graph as the session aims it now, tracked by `tracker`. */
    const describe = (t: CalibratedTriple, tracker: TrackerType | null) => {
      const scales = matchLoop.scales();
      return disparityScopeGraph(t, {
        ...crops(),
        scales,
        heatmap,
        vergence: { ...vergenceParams(), set: { n: write.n, point: s.state.target, dof } }, // a new node takes it whole
      }, tracker);
    };

    // --- chained tracker: arm + result feed -------------------------

    /** Publish the `overridden` telemetry on transitions only. */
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
      armRun++;
      syncVergence();
      s.telemetry({ tracker_lost: false }); // (re-)armed — the latch cleared
    }

    /** Runs the first of `types` that starts on the wide picture. When none does,
     *  the target follows the pointer only. */
    function startTracker(types: readonly TrackerType[]): void {
      if (!graph || !triple) return;
      tk = runningTrackerType = null;
      let fault: string | null = null;
      for (const type of types) {
        try {
          graph.apply(describe(triple, type));
          tk = trackerOf(trackerNode(triple));
          runningTrackerType = type;
          break;
        } catch (error) {
          fault ??= errorLine(error);
          report("disparity-scope", `tracker ${type} did not start: ${errorLine(error)}`, "warning");
          tk = null;
          graph.apply(describe(triple, null));
        }
      }
      s.telemetry({ tracker_fault: runningTrackerType ? null : fault });
    }

    /** HOT-SWAP the object-tracker engine mid-session (spec §tracker): re-arms iff
     *  armed, and stays on the running engine when the new one does not start. A
     *  tracker being read cannot be replaced, so the old one goes first. */
    function swapTracker(type: TrackerType): void {
      if (!graph || !triple || type === runningTrackerType) return;
      const before = runningTrackerType, wasArmed = trackerArmed || !before && s.state.tracker_enabled;
      trackerArmed = trackerActive = false;
      graph.apply(describe(triple, null));
      startTracker(before ? [type, before] : [type]);
      if (runningTrackerType && runningTrackerType !== type) s.setState("tracker_type", runningTrackerType);
      if (wasArmed) armTracker(s.state.target);
    }

    /** The object is lost (ten misses in the node), or its tracker brings nothing
     *  any more: the eyes stay on the last target (spec §tracker). */
    function markTrackerLost(): void {
      trackerArmed = trackerActive = false;
      // A latched manual hold outlives the tracker.
      if (windowStart !== -Infinity) windowStart = now();
      s.telemetry({ tracker_bbox: null, tracker_lost: true });
      syncVergence();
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
      syncVergence();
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
      syncVergence();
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

    let lastTrackerResultAt = 0;

    // --- PID-node override slot (generic volts path ONLY) --------

    /** Mirror the server-authoritative override slot into contract state so the
     *  renderer's `usePidOverride` proxy reads `engaged`/`value` back. */
    function publishOverride(): void {
      s.setState(
        "pidOverride",
        { engaged: override.engaged, value: override.value },
      );
    }

    // --- two-stage auto-tune (spec §autotune) ---
    // Session-driven, drawer-gated; experiments run on hardware. The node holds; the
    // run writes the DOFs a relay wants, and lets the law step for a trial.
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

    function tuningWith(g: GainSet): Tuning {
      return {
        ...cloneTuning(s.state.tuning),
        ...g,
      };
    }

    function currentGainSet(): GainSet {
      const t = s.state.tuning;
      return { pan: t.pan, depth: t.depth, v_shift: t.v_shift };
    }

    function autotuneRefusal(): string | null {
      if (!triple || !triple.undistort) return "no calibration";
      if (dragging) return "release the drag first";
      // An armed/enabled tracker is NOT a refusal: startAutotune's
      // disengageAutoVergence() turns it off honestly (toggle included) —
      // a tune click takes over the same way a slider write does.
      if (override.engaged) return "release the PID override first";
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
     *  explicitly. */
    function finishAutotune(o: { phase: "done" | "failed" | "aborted"; gains: GainSet | null }): void {
      autotuneRun = trial = null;
      if (o.phase === "done" && o.gains) s.setState("tuning", tuningWith(o.gains));
      else if (preTune && !tuneKeepTuning) s.setState("tuning", preTune.tuning);
      if (preTune) {
        s.setState("target", preTune.target);
        steerCrops();
        command({ point: preTune.target, dof: preTune.pose });
      }
      preTune = null;
      status = "held"; // the disengage latch persists (windowStart -Infinity)
      syncVergence();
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
      trial = { gains: null, step: false };
      preTune = {
        tuning: cloneTuning(s.state.tuning),
        pose: dof,
        target: { ...s.state.target },
      };
      tuneT0 = now();
      tuneSensitivity = s.state.tuning.sensitivity;
      const epoch = ++tuneEpoch;
      const baseTarget = { ...s.state.target };
      autotuneRun = new AutotuneRun(
        stage,
        {
          dof: Object.fromEntries((["panX", "panY", "verge", "v_shift"] as const).map((key) => {
            const limit = limits()[key === "panX" || key === "panY" ? "pan" : key];
            return [key, {
              get: () => dof[key],
              set: (v: number) => command({ dof: { [key]: v } }),
              range: [key === "verge" ? 0 : -limit, limit],
            }];
          })) as AutotuneHooks["dof"],
          applyGains: (g) => {
            if (epoch !== tuneEpoch || !trial) return;
            trial.gains = g; // live, not persisted
            syncVergence();
          },
          setTargetOffset: (px) => {
            if (epoch !== tuneEpoch) return;
            const point = { x: baseTarget.x + px, y: baseTarget.y };
            s.setState("target", point);
            steerCrops();
            command({ point });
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

    /** Feeds a live tune one pair and does what it says: hold, take the DOF its relay
     *  wrote, or let the law step at the trial gains. */
    function autotuneStep({ error, scores }: VergenceResult): void {
      status = "autotune";
      if (!error || !autotuneRun) return;
      const minScore = s.state.tuning.min_score;
      const { mode } = autotuneRun.feed({
        t: tuneNow(), errors: error, scoreOk: scores.L >= minScore && scores.R >= minScore,
      });
      if (trial) trial.step = mode === "step";
      syncVergence();
    }

    // --- what the nodes show (spec §match-join) ----------

    function onMatch(side: Eye, v: MatchResult): void {
      // The correlation heatmap → this side's session frame channel.
      if (v.heatmap) s.frame(side === "L" ? "match_left" : "match_right", v.heatmap);
      const { rect: rectFull } = matchLoop.lift(v);
      s.telemetry(
        side === "L"
          ? { match_left: { rect: rectFull, score: v.score } }
          : { match_right: { rect: rectFull, score: v.score } },
      );
      // The tile the guide overlay draws, in this strip frame's pixels.
      if (side === "L") s.telemetry({ match_center: { rect: matchLoop.tileRect(VEC.sub(s.state.target, v.origin)) } });
    }

    let shown = { pairs: 0, results: 0 };

    function onVergence(r: VergenceResult): void {
      const { track } = r;
      // The operator wrote again since: what the node showed before is not news.
      const current = r.set === write.n;
      if (current) dof = r.dof;
      if (track.results !== shown.results) lastTrackerResultAt = now();
      if (trackerArmed && !dragging && track.follow === armRun) {
        if (track.lost) markTrackerLost();
        else if (track.tracking && track.results !== shown.results) {
          trackerActive = true;
          // Tracking is activity, but it never ends a manual hold.
          if (windowStart !== -Infinity) windowStart = now();
          if (current) s.setState("target", r.target);
          s.telemetry({ tracker_bbox: track.bbox });
          publishOverridden(false);
        }
      }
      if (r.verdict === "skewed") status = "pair skew";
      if (r.verdict === "stale") status = "match stale";
      const paired = r.pairs !== shown.pairs;
      if (paired) lastPairAt = now();
      if (triple?.undistort && (paired || r.verdict === "stale" || r.verdict === "skewed")) showLock(lockOf(r));
      if (r.repeating !== repeating) s.telemetry({ vergence_repeating: repeating = r.repeating });
      if (paired && !motion?.halted) onPair(r);
      shown = { pairs: r.pairs, results: track.results };
      syncVergence();
    }

    function showLock(next: VergenceLock | null): void {
      if (next !== lock) s.telemetry({ vergence_lock: lock = next });
    }

    function onPair(r: VergenceResult): void {
      if (dragging) windowStart = now(), leastError = Infinity; // a drag is activity
      else if (r.verdict === "stepped" && nearer(r) && windowStart !== -Infinity) windowStart = now();
      if (autotuneRun && !dragging) autotuneStep(r);
      else status = pairStatus(r);
      if (aimed && !following) follow();
    }

    let leastError = Infinity;
    /** The loop still converges: the error is less than ever since the last write. */
    function nearer({ set, error }: VergenceResult): boolean {
      if (!error) return false;
      if (set !== leastOf) leastOf = set, leastError = Infinity;
      const now = Math.hypot(error.panX, error.panY, error.verge, error.v_shift);
      if (!(now < CONVERGING * leastError)) return false;
      leastError = now;
      return true;
    }
    let leastOf = 0;

    function pairStatus({ verdict, settled }: VergenceResult): string {
      if (!triple?.undistort) return "no calibration";
      if (dragging || override.engaged) return "manual";
      if (autoVergenceDisabled()) {
        const base = s.state.tuning.timeout < 0 ? "auto off" : "held";
        return trackerActive ? `${base} · following` : base;
      }
      if (frozen()) return "frozen";
      if (verdict === "not following") return "mirrors not following";
      return verdict === "low score" || verdict === "ambiguous" ? verdict : settled ? "locked" : "hunting";
    }

    // --- actuation (spec §actuation) -------------------------------------------
    // Each lane follows its eye's track, which the `vergence` node feeds through that
    // eye's `mirror-out`. Nothing here runs between a frame and a mirror.

    function runMotion(action: string, fn: (lease: MotionLease) => void): boolean {
      const l = motion?.lease;
      return !!l && motionStatus.run(action, () => fn(l));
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
      const l = motion?.lease;
      if (triple?.undistort)
        runMotion("Aim", (lease) => restTracks(lease, {
          ray: triple!.conv.P2A.C(s.state.target, false), pan: { x: dof.panX, y: dof.panY },
          verge: dof.verge, v_shift: dof.v_shift, baselineMm: s.state.baseline,
        }));
      command({});
      aimed = true;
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
        commanded_distance: vergeToDistance(dof.verge, s.state.baseline),
        L_PX: PX("L"),
        R_PX: PX("R"),
        status,
        pids: dof,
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
      triggerSync.setActive(true);

      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "pipeline", label: "Building vision pipeline" },
        { id: "tracker", label: "Starting tracker" },
        { id: "controller", label: "Wiring controllers" },
      ]);
      monitor.start("lease");
      const t = await openTriple(scope, s); // drains LAST
      if (!t) return; // frozen at "Leasing cameras" — honest (contention/fail)
      monitor.done("lease");
      triple = t;
      scope.defer(() => {
        triple = null;
      });

      // Per-triple baseline: `baseline_mm`, else 200 (`resolveBaseline`). Activate-time only
      // (a Settings edit applies on the next start).
      const resolvedBaseline = resolveBaseline(t.baselineMm);
      s.setState("baseline", resolvedBaseline);

      monitor.start("pipeline");
      wide = sizeOf(t.leases.C.camera);
      // The needle scale base; L and R share a resolution (spec §needle-geometry).
      fovea = sizeOf(t.leases.L.camera);
      s.telemetry({ size: { ...wide } });

      // The first open aims at the centre of the wide frame.
      if (!aimedOnce) s.setState("target", { x: wide.width / 2, y: wide.height / 2 });
      aimedOnce = true;
      write = { n: write.n + 1, point: s.state.target, dof };

      graph = ownGraph(scope, "disparity-scope");
      scope.defer(() => {
        graph = null;
      });
      graph.apply(describe(t, null));
      monitor.done("pipeline");

      monitor.start("tracker");
      scope.defer(() => {
        tk = runningTrackerType = null;
        trackerArmed = trackerActive = false;
      });
      startTracker([s.state.tracker_type]);
      monitor.done("tracker");

      monitor.start("controller");
      // The scores are drawn only while a debugger shows them.
      const HEATMAP_FRAMES = ["match_left", "match_right"] as const;
      const syncHeatmapInterest = (): void => {
        const want = HEATMAP_FRAMES.some((f) => s.frameInterested(f));
        if (want === heatmap) return;
        heatmap = want;
        for (const eye of EYES) graph?.setParams<"template-match">(MATCH[eye], { heatmap });
      };
      for (const side of EYES) scope.defer(graph.tap<MatchResult>(MATCH[side], "display", (r) => onMatch(side, r)));
      scope.defer(s.onFrameInterestChange(syncHeatmapInterest));
      syncHeatmapInterest(); // a debugger already open declared interest early
      scope.defer(graph.tap<VergenceResult>(VERGENCE, "control", onVergence));

      // The motion lease (spec §actuation): each eye's `mirror-out` feeds its track; the
      // lanes follow the tracks once the triple's steering calibration has landed.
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
          syncVergence();
          motionStatus.halted(on);
        },
      });
      scope.defer(() => {
        motion = null;
        aimed = following = false;
      });
      const lease = motion.lease;
      scope.defer(lease.onFault(f => motionStatus.fault(f)));
      for (const eye of EYES) lease.attachTrackSource(TRACK[eye], MIRROR[eye]);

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
            trackerResultStale(now() - lastTrackerResultAt)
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
          syncVergence();
          if (lock && now() - lastPairAt > LOCK_STALE_MS) showLock("stale");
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
      autotuneRun = preTune = trial = null;
    }

    /** After the drain: the next activation starts clean. */
    function idleSession(): void {
      triggerSync.setActive(false);
      dof = ZERO_DOF;
      sent = "";
      shown = { pairs: 0, results: 0 };
      lastTrackerResultAt = 0;
      motionStatus.set(null);
      dragging = false;
      overriddenTele = false;
      pendingTrackerType = null;
      override = createOverrideSlot();
      publishOverride();
      status = "initializing";
      lock = null;
      repeating = false;
      leastError = Infinity;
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
        "vergence_lock",
        "vergence_repeating",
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
            }
            tk?.override(p);
            s.setState("target", p);
            steerCrops();
            publishOverridden(true);
            status = "manual";
            windowStart = now();
            // A drag starts with both eyes on the raw cursor ray, parallel (spec §drag).
            command({ point: p, dof: phase === "down" && !override.engaged ? ZERO_DOF : undefined });
          } else {
            dragging = false;
            windowStart = now(); // drag end restarts the convergence window
            // From parallel, a target that repeats would lock on the repeat nearest to infinity.
            if (repeating && operatorVerge !== null && !override.engaged) command({ dof: { verge: operatorVerge } });
            publishOverridden(false);
            if (tk) {
              // releaseOverride RE-ARMS the tracker at the drag end; the law goes
              // on from the drag's own pose (spec §drag).
              tk.releaseOverride();
              trackerArmed = s.state.tracker_enabled;
              trackerActive = false;
              armRun++;
            }
            syncVergence();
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
          operatorVerge = null;
          if (!override.engaged) command({ dof: ZERO_DOF });
        },
        async setPid({ dof: key, value }) {
          // Bidirectional slider write: latch the hold FIRST (even mid-track),
          // so the next match pair can't fight the
          // manual value, then apply + actuate from the new DOF state. The
          // tracker stays armed: the foveas keep following its target
          // through the manual DOF values (controlStep's disabled branch).
          cancelAutotune("manual DOF write"); // slider takeover wins
          latchManualHold();
          status = "held";
          // A pinned override outranks it.
          if (key === "verge") operatorVerge = value;
          if (!override.engaged) command({ dof: { [key]: value } });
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
            syncVergence();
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
        async pidOverride(request) {
          if (!graph) return;
          const state = applyPidOverride(override, request);
          if (state.engaged && state.value) {
            status = "manual";
            command({ dof: state.value });
          } else if (!state.engaged) {
            windowStart = now(); // released → restart freeze window
          }
          s.setState("pidOverride", state);
          syncVergence();
        },
        ...files.commands,
      },
      watch: {
        tuning() {
          // A client gain write mid-run cancels the tune but KEEPS the user's
          // tuning (spec §autotune).
          cancelAutotune("tuning changed", true);
          // Expansion re-shapes the strip crop; scale retunes the scalers.
          steerCrops();
          retuneScalers();
        },
        baseline() {
          syncVergence();
        },
        zoom() {
          // Zoom re-shapes both crops AND the tile/strip scale geometry.
          steerCrops();
          retuneScalers();
        },
        kernel() {
          // Re-arm live at the current target so the template size takes effect
          // immediately (a drag's release re-arms anyway).
          if (trackerArmed && !dragging) armTracker(s.state.target);
        },
        tracker_enabled(on) {
          if (!on) {
            trackerArmed = trackerActive = false;
            s.telemetry({ tracker_bbox: null });
            syncVergence();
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
