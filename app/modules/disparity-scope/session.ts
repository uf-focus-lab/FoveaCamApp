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
import { defineRigApp, type FileCommand, type Rig, type Visit } from "@orchestrator/rig-app";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, useMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { activeController } from "@orchestrator/controller";
import { modelledVolts, type MotionLease } from "@orchestrator/motion-node";
import { errorLine } from "@lib/util/errors";
import { report } from "@orchestrator/diagnostics";
import { createTriggerSync, type PairExposureRequest } from "@orchestrator/trigger-sync";
import { resolveBaseline } from "@lib/calibration-data";
import { sizeOf, type TrackerType } from "@orchestrator/graph-nodes";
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
import { matchStaleMsFor } from "./trigger-sync";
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

function cloneTuning(t: Tuning): Tuning {
  return { ...t };
}

/** An error counts as less only by this much, so that noise is no progress. */
const CONVERGING = 0.95;

/** Where the loop stood when the last window went: a reloaded one goes on from there. */
interface Stood {
  /** In the wide frame; null before the first visit. */
  aim: Point2d | null;
  /** The state `target` then. */
  target: Point2d | null;
  dof: PidReadout;
  /** The Verge the operator wrote last, null after a reset. */
  verge: number | null;
  /** Since the loop last got nearer (spec §freeze-window); null: corrections were on hold. */
  idleMs: number | null;
}

export default function disparityScopeSession(): ServerSession<typeof disparity> {
  let stood: Stood = { aim: null, target: null, dof: ZERO_DOF, verge: null, idleMs: 0 };
  return defineRigApp("disparity-scope", disparity, {
    steps: [
      { id: "pipeline", label: "Building vision pipeline" },
      { id: "tracker", label: "Starting tracker" },
      { id: "controller", label: "Wiring controllers" },
    ],
    files: { note: "disparity-scope: raw stacks, no per-shot mirror pose (no wrap)", center: widePipe },
    settings: { resetTuning: () => ({ tuning: cloneTuning(DEFAULT_TUNING) }) },
    open: (rig, s) => openVisit(rig, s, stood, (at) => (stood = at)),
  });
}

/** One visit of the app: everything it knows, from the cameras leased to the app closed. */
function openVisit({ scope, triple, graph, step, every }: Rig, s: ServerSession<typeof disparity>, left: Stood, leave: (at: Stood) => void): Visit<typeof disparity, "resetTuning" | FileCommand> {
  let motion: MotionSession | null = null;
  const calibrated = () => motion?.calibrated ?? false;
  /** A window shows the match scores. */
  let heatmap = false;
  /** Wide (C) frame dims — the crop/scale geometry base. */
  const wide: Size = sizeOf(triple.leases.C.camera);
  const inFrame = ({ x, y }: Point2d): Point2d =>
    ({ x: Math.max(0, Math.min(wide.width, x)), y: Math.max(0, Math.min(wide.height, y)) });
  const pointed = () => inFrame(s.state.target ?? { x: wide.width / 2, y: wide.height / 2 });
  /** A target set while the app was closed counts as a click at the opening. */
  const stood: Stood = left.aim && s.state.target !== left.target
    ? { aim: null, target: null, dof: { ...ZERO_DOF, verge: left.verge ?? 0 }, verge: left.verge, idleMs: 0 } : left;
  /** Fovea (L/R) source frame dims — the NEEDLE scale base when the measured
   *  magnification wins (see `needleGeometry` + spec §needle-geometry). */
  const fovea: Size = sizeOf(triple.leases.L.camera); // R has the same
  /** The generic override's value while a client pins the DOFs. */
  const override = createOverrideSlot<PidReadout>();
  /** What the `vergence` node holds, as far as this side knows. */
  let dof: PidReadout = stood.dof;
  /** Where the scope is aimed: at the state `target`, or at what the tracker follows. */
  let aimed = stood.aim ?? pointed();
  function aimAt(at: Point2d): void {
    s.telemetry({ aim: aimed = at });
  }
  /** The operator's last write, which the node takes once per `n`. */
  let write: NonNullable<VergenceParams["set"]> = { n: 0 };
  /** The vergence params last sent. */
  let sent = "", steered = 0;
  const motionStatus = createLeaseStatus("disparity-scope", fault => s.telemetry({ fault }));

  let windowStart = stood.idleMs === null ? -Infinity : now() - stood.idleMs;
  let status = "initializing";
  let lock: VergenceLock | null = null, repeating = false, lastPairAt = 0;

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
    geometry: () => ({ wide, fovea, magnification: triple.magnification ?? null,
      zoomOverride: triple.zoomOverride ?? null, knob: s.state.zoom }),
    tuning: () => s.state.tuning,
  });

  const limits = () => ({
    pan: SHIFT_LIMIT,
    verge: distanceToVerge(VERGE_MIN_DISTANCE_MM, s.state.baseline),
    v_shift: VSHIFT_LIMIT,
  });

  function vergenceParams(): VergenceParams {
    const { undistort } = triple, { min_score, pan, depth, v_shift } = s.state.tuning;
    return {
      scale: matchLoop.stripScale,
      lens: undistort ? { focal: { ...undistort.focal }, center: { ...undistort.center } } : undefined,
      baselineMm: s.state.baseline,
      share: { pan, verge: depth, v_shift },
      limits: limits(),
      minScore: min_score,
      hold: dragging || override.engaged || frozen(),
      follow: followRun(),
      set: write,
      partnerMs: matchStaleMsFor(triggerSync.engaged, triggerSync.minIntervalMs),
    };
  }

  /** Tells the node what changed. */
  function syncVergence(): void {
    const params = vergenceParams(), next = JSON.stringify(params);
    if (next === sent) return;
    sent = next;
    graph.setParams<"vergence">(VERGENCE, params);
    if (params.follow === steered) return;
    steered = params.follow!;
    steerCrops();
  }

  /** The Verge the operator wrote last, null after a reset. */
  let operatorVerge: number | null = stood.verge;
  /** The eyes go there at once, standing still. */
  function command(change: { point?: Point2d; dof?: Partial<PidReadout> }): void {
    if (change.dof) dof = clampDof({ ...dof, ...change.dof }, limits());
    write = { n: write.n + 1, point: change.point, dof: change.dof && pick(dof, Object.keys(change.dof) as (keyof PidReadout)[]) };
    syncVergence();
    if (sentToTracks && !following) follow();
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
    strip: cropAt(matchLoop.stripRect(aimed), matchLoop.stripSize()),
    tile: cropAt(matchLoop.tileRect(aimed), matchLoop.tileSize()),
  });

  /** Re-steer both crops to the current target/zoom/expansion. */
  function steerCrops(): void {
    const { strip, tile } = crops();
    graph.setParams<"fovea">(tilePipe(triple), tile);
    graph.setParams<"fovea">(stripPipe(triple), strip);
  }

  /** Retune the strip and both needles to one px-per-wide-px scale. */
  function retuneScalers(): void {
    setMatchScales(graph, chainOf(triple), triple, matchLoop.scales());
    syncVergence();
  }

  /** The graph as the session aims it now, tracked by `tracker`. */
  const describe = (tracker: TrackerType | null) => {
    const scales = matchLoop.scales();
    return disparityScopeGraph(triple, {
      ...crops(),
      scales,
      heatmap,
      vergence: { ...vergenceParams(), set: { n: write.n, point: aimed, dof } }, // a new node takes it whole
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
    tk = runningTrackerType = null;
    let fault: string | null = null;
    for (const type of types) {
      try {
        graph.apply(describe(type));
        tk = trackerOf(trackerNode(triple));
        runningTrackerType = type;
        break;
      } catch (error) {
        fault ??= errorLine(error);
        report("disparity-scope", `tracker ${type} did not start: ${errorLine(error)}`, "warning");
        tk = null;
        graph.apply(describe(null));
      }
    }
    s.telemetry({ tracker_fault: runningTrackerType ? null : fault });
  }

  /** HOT-SWAP the object-tracker engine mid-session (spec §tracker): re-arms iff
   *  armed, and stays on the running engine when the new one does not start. A
   *  tracker being read cannot be replaced, so the old one goes first. */
  function swapTracker(type: TrackerType): void {
    if (type === runningTrackerType) return;
    const before = runningTrackerType, wasArmed = trackerArmed || !before && s.state.tracker_enabled;
    trackerArmed = trackerActive = false;
    graph.apply(describe(null));
    startTracker(before ? [type, before] : [type]);
    if (runningTrackerType && runningTrackerType !== type) s.setState("tracker_type", runningTrackerType);
    if (wasArmed) armTracker(aimed);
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

  // --- what the nodes show (spec §match-join) ----------

  function onMatch(side: Eye, v: MatchResult): void {
    // The correlation heatmap → this side's session frame channel.
    if (v.heatmap) s.frame(side === "L" ? "match_left" : "match_right", v.heatmap);
    const told = matchLoop.told(v);
    s.telemetry(side === "L" ? { match_left: told } : { match_right: told });
    // The tile the guide overlay draws, in this strip frame's pixels.
    if (side === "L") s.telemetry({ match_center: { rect: matchLoop.tileRect(VEC.sub(aimed, v.origin)) } });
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
        if (current) aimAt(r.target);
        s.telemetry({ tracker_bbox: track.bbox });
        publishOverridden(false);
      }
    }
    if (r.verdict === "stale") status = "match stale";
    const paired = r.pairs !== shown.pairs;
    if (paired) lastPairAt = now(), s.telemetry({ vergence_eyes: r.eyes });
    if (triple.undistort && (paired || r.verdict === "stale")) showLock(lockOf(r));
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
    status = pairStatus(r);
    if (sentToTracks && !following) follow();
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
    if (!triple.undistort) return "no calibration";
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
  let sentToTracks = false;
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
    if (triple.undistort)
      runMotion("Aim", (lease) => restTracks(lease, {
        ray: triple.conv.P2A.C(aimed, false), pan: { x: dof.panX, y: dof.panY },
        verge: dof.verge, v_shift: dof.v_shift, baselineMm: s.state.baseline,
      }));
    command({});
    sentToTracks = true;
    if (follow() || !l) return;
    void l.energize().then(() => { if (motion?.lease === l && !motion.halted && !following) follow(); }, () => {});
  }

  /** Pose telemetry from the planner's modelled mirror. */
  function publishPose(): void {
    const pose = motion?.lease.poseAt(hostNowNs());
    const side = (p: typeof pose, eye: Eye): Pos => {
      const v = modelledVolts(p, eye);
      return v ? { x: v.x, y: v.y } : { ...ORIGIN_POS };
    };
    const volt = { L: side(pose, "L"), R: side(pose, "R") };
    const conv = triple.conv;
    const vergence = conv ? conv.V2A.L(volt.L).x - conv.V2A.R(volt.R).x : 0;
    // A2P.C throws on an uncalibrated wide camera (spec §teardown).
    const PX = (eye: Eye): Point2d =>
      triple.undistort ? triple.conv.A2P.C(triple.conv.V2A[eye](volt[eye]), false) : ZERO;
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

  // --- opening ----------------------------------------------------------

  // Resolved here only: a Settings edit applies on the next start.
  s.setState("baseline", resolveBaseline(triple.baselineMm));
  s.telemetry({ size: { ...wide }, match_magnification: matchLoop.measuredZoom(), zoom_override: triple.zoomOverride ?? null });
  aimAt(aimed);
  dof = clampDof(dof, limits()); // the baseline may have changed
  write = { n: 1, point: aimed, dof };
  triggerSync.setActive(true);
  scope.defer(() => {
    s.setState("pidOverride", { engaged: false, value: null });
    // A drag holds the eyes parallel, and its release would have brought the Verge back.
    const verge = dragging ? operatorVerge ?? dof.verge : dof.verge;
    leave({ aim: aimed, target: s.state.target, dof: { ...dof, verge }, verge: operatorVerge, idleMs: windowStart === -Infinity ? null : now() - windowStart });
  });

  step("pipeline");
  graph.apply(describe(null));

  step("tracker");
  startTracker([s.state.tracker_type]);

  step("controller");
  // The scores are drawn only while a debugger shows them.
  const HEATMAP_FRAMES = ["match_left", "match_right"] as const;
  const syncHeatmapInterest = (): void => {
    const want = HEATMAP_FRAMES.some((f) => s.frameInterested(f));
    if (want === heatmap) return;
    heatmap = want;
    for (const eye of EYES) graph.setParams<"template-match">(MATCH[eye], { heatmap });
  };
  for (const side of EYES) scope.defer(graph.tap<MatchResult>(MATCH[side], "display", (r) => onMatch(side, r)));
  scope.defer(s.onFrameInterestChange(syncHeatmapInterest));
  syncHeatmapInterest(); // a debugger already open declared interest early
  scope.defer(graph.tap<VergenceResult>(VERGENCE, "control", onVergence));

  // The motion lease (spec §actuation): each eye's `mirror-out` feeds its track; the
  // lanes follow the tracks once the triple's steering calibration has landed.
  motion = useMotionLease(scope, {
    owner: "disparity-scope",
    triple,
    poseLinks: { L: nodeId.undistort(triple.leases.L.camera.serial), R: nodeId.undistort(triple.leases.R.camera.serial) },
    aim,
    adjust: (c) => ({ ...c, geometry: { ...c.geometry, baselineMm: s.state.baseline } }),
    halted: (on) => {
      if (on) {
        following = false;
        status = "held";
      }
      syncVergence();
    },
    outputOff: motionStatus.halted,
  });
  scope.defer(() => {
    motion = null;
    sentToTracks = following = false;
  });
  const lease = motion.lease;
  scope.defer(lease.onFault(f => motionStatus.fault(f)));
  for (const eye of EYES) lease.attachTrackSource(TRACK[eye], MIRROR[eye]);

  // The telemetry and retry tick.
  every(VOLT_TELEMETRY_INTERVAL_MS, () => {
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
    // Trigger-sync (spec §trigger-sync): the latched intent retries
    // engagement on this tick; once engaged, the achieved-rate readout
    // publishes at the same throttle.
    triggerSync.tick();
    syncVergence();
    if (lock && now() - lastPairAt > LOCK_STALE_MS) showLock("stale");
    publishPose();
  });
  // Auto-follow was left on: arm the fresh tracker at the current target.
  if (s.state.tracker_enabled) armTracker(aimed);

  // The camera leases must still be live when trigger-sync returns them to
  // free-run, and nothing re-engages it once it is off (spec §trigger-sync).
  scope.defer(async () => {
    triggerSync.setActive(false);
    await triggerSync.stop();
  });

  function point(at: Point2d, phase: "down" | "move" | "up"): void {
    const p = inFrame(at);
    // Drag = parallel follow (spec §drag): down/move engage the tracker
    // override AND directly drive the foveas to the cursor ray.
    if (phase !== "up") {
      if (phase === "down") {
        dragging = true;
        trackerActive = false;
        s.telemetry({ tracker_bbox: null });
      }
      tk?.override(p);
      s.setState("target", p);
      aimAt(p);
      steerCrops();
      publishOverridden(true);
      status = "manual";
      windowStart = now();
      // A drag starts with both eyes on the raw cursor ray, parallel (spec §drag).
      command({ point: p, dof: phase === "down" && !override.engaged ? ZERO_DOF : undefined });
    } else {
      dragging = false;
      windowStart = now(); // drag end restarts the convergence window
      if (operatorVerge !== null && !override.engaged) command({ dof: { verge: operatorVerge } });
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
  }

  return {
    commands: {
      async pointer({ p, phase }) { point(p, phase); },
      async reset_vergence() {
        operatorVerge = null;
        if (!override.engaged) command({ dof: ZERO_DOF });
      },
      async setPid({ dof: key, value }) {
        // Bidirectional slider write: latch the hold FIRST (even mid-track),
        // so the next match pair can't fight the
        // manual value, then apply + actuate from the new DOF state. The
        // tracker stays armed: the foveas keep following its target
        // through the manual DOF values (controlStep's disabled branch).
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
          latchManualHold();
          status = "held";
        } else if (windowStart === -Infinity) {
          windowStart = now(); // the tracker-toggle re-engage semantics
          motion?.steerable();
          syncVergence();
          publishPaused();
        }
      },
      async pidOverride(request) {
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
    },
    watch: {
      // A patch of the target is a click there, or one more point of a drag under way.
      target() {
        const p = pointed(), released = !dragging;
        point(p, released ? "down" : "move");
        if (released) point(p, "up");
      },
      tuning() {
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
        if (trackerArmed && !dragging) armTracker(aimed);
      },
      tracker_enabled(on) {
        if (!on) {
          trackerArmed = trackerActive = false;
          s.telemetry({ tracker_bbox: null });
          syncVergence();
        } else if (!dragging) {
          // Toggling the tracker back on HANDS CONTROL BACK: clear the
          // manual-hold latch here — onTrack deliberately preserves it
          // so this is the explicit re-engage path.
          windowStart = now();
          motion?.steerable();
          armTracker(aimed);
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
  };
}
