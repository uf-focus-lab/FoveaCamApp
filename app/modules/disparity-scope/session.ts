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
import { acquireTriple, type CalibratedTriple } from "@orchestrator/calibration";
import { keepLeaseCalibrated, type LeaseCalibration } from "@orchestrator/lease-calibration";
import { read } from "@orchestrator/store-hub";
import { activeController } from "@orchestrator/controller";
import { motionNode, type LeaseFault, type MotionLease } from "@orchestrator/motion-node";
import { guarded, guardedAsync, report } from "@orchestrator/diagnostics";
import { createTriggerSync, type PairExposureRequest } from "@orchestrator/trigger-sync";
import { readAnaglyphStyle, subscribeAnaglyphStyle } from "@orchestrator/anaglyph-style";
import { DEFAULT_ANAGLYPH_STYLE, type AnaglyphStyle } from "../../../docs/schema/anaglyph.js";
import { resolveBaseline } from "@lib/calibration-data";
import { DisposerBag, publishSerials, releaseLeases } from "@orchestrator/session-resources";
import { ORIGIN_POS, radians, VOLT_TELEMETRY_INTERVAL_MS } from "@orchestrator/fovea-pipeline";
import { createVisionWorker, type VisionWorkerHandle } from "@orchestrator/vision-worker-host";
import {
  advertiseHomographyUndistortPipe,
  advertiseUndistortPipe,
  retireUndistortPipe,
  type UndistortPipeSeam,
} from "@orchestrator/undistort-pipe";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { registerGraphWiring } from "@orchestrator/graph-topology";
import {
  applyPidOverride,
  createPidNode,
  outputOf,
  type PidNodeHandle,
} from "@orchestrator/pid-node";
import type { PipeBroker } from "@orchestrator/pipe-session";
import type { PipeInput, VisionResult } from "@orchestrator/vision-worker-protocol";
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
  foveaTileSize,
  matchMagnification,
  recordTarget,
  stepVergence,
  targetAtEpoch,
  type ScopeProjection,
  type TargetSample,
  type VergenceControllers,
} from "@lib/vergence/vergence";
import { hostNowNs } from "@orchestrator/time-align";
import { createSlicePipe, type SliceHandle, type SlicePipeSeam } from "@orchestrator/slice-pipe";
import { createScalePipe, type ScaleHandle, type ScalePipeSeam } from "@orchestrator/scale-pipe";
import {
  createStereoPipe,
  SIGNED_DISPARITY_HEATMAP_RANGE,
  SIGNED_DISPARITY_WINDOW,
  type StereoHandle,
  type StereoPipeSeam,
} from "@orchestrator/stereo-pipe";
import { createHeatmapPipe, type HeatmapHandle, type HeatmapPipeSeam } from "@orchestrator/heatmap-pipe";
import {
  createCompositePipe,
  type CompositeHandle,
  type CompositeParams,
  type CompositePipeSeam,
} from "@orchestrator/composite-pipe";
import type { TemplateMatchValues } from "@orchestrator/template-match-kernel";
import {
  consumeTracker,
  createDisparityTrackerFeed,
  TRACKER_STALL_DEADLINE_MS,
  trackerResultStale,
} from "./tracker-feed";
import { matchPartnerStale } from "@lib/vergence/match-join";
import { matchStaleMsFor, pairEpochGateTrips } from "./trigger-sync";
import {
  AutotuneRun,
  type AutotuneStage,
  type DofErrors,
  type GainSet,
} from "./autotune";
import { EYES, faultName, steering, TRACK, type Pinhole } from "./steering";
import { makeMat } from "@lib/mat";
import { PID, PID2D, type PidParams } from "@lib/pid";
import { distanceToVerge, fixation, vergeToDistance, vergenceToDistance } from "@lib/stereo";
import { RECT, VEC } from "@lib/util/geometry";
import type { Point2d, Rect, Size } from "core/Geometry";
import type { Pos } from "@lib/eyes";
// Direct core import in a session — accepted precedent; PURE logic lives in
// tracker-feed.ts/vergence.ts so vitest never loads the native addon.
import {
  createChainedHybridTracker,
  createChainedTracker,
  createImmPredictor,
  type ImmPredictor,
  type KcfTracker,
  type TrackerMeter,
} from "core/Tracker";
import { swapTracker, type TrackerType } from "./tracker-swap";
import type { PortLink } from "../../../core/dist/types";
import { registerNativeProbe } from "@orchestrator/native-probes";
import type { WorkloadSnapshot } from "@lib/orchestrator/stats";
import { createRawRecording } from "@orchestrator/raw-recording";
import {
  createCaptureHelper,
  rawTripleShot,
  type CaptureHelper,
} from "@orchestrator/capture-helper";
import type { RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";

const ZERO: Point2d = { x: 0, y: 0 };
const now = () => performance.now();

const SHIFT_LIMIT = radians(SHIFT_LIMIT_DEG);
const VSHIFT_LIMIT = radians(VSHIFT_LIMIT_DEG);
const DT_MAX_FRAMES = 10;
const TRACKER_LOST_TOLERANCE = 10;
/** The least time a motion fault stays on the status line; it clears once a later plan is accepted. */
const FAULT_HOLD_MS = 2000;
/** The IMM bricks' prediction stream has no consumer; run it at the floor. */
const IMM_PREDICTION_RATE_HZ = 60;

/** Adapt a native tracker meter to the `WorkloadSnapshot` shape (keyed by node
 *  id so it folds onto the graph node's badge). */
function trackerWorkload(name: string, m: TrackerMeter): WorkloadSnapshot {
  const t = Date.now();
  return {
    name,
    window: { startedAt: t - m.uptimeMs, snapshotAt: t, uptimeMs: m.uptimeMs },
    utilization: m.utilization,
    busyMs: m.busyMs,
    inputs: m.inputs,
    outputs: m.outputs,
    drops: { total: m.dropTotal, ratePerSec: 0, byReason: {} },
  };
}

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

export default function disparityScopeSession(
  broker: PipeBroker,
  undistortSeam: UndistortPipeSeam,
  sliceSeam: SlicePipeSeam,
  scaleSeam: ScalePipeSeam,
  stereoSeam: StereoPipeSeam,
  heatmapSeam: HeatmapPipeSeam,
  compositeSeam: CompositePipeSeam,
  rawPipes: RawPipeRegistry,
  compress?: CompressPipeSeam,
): ServerSession<typeof disparity> {
  return defineResourceSession("disparity-scope", disparity, (s) => {
    let triple: CalibratedTriple | null = null;

    // Capture + recording over the leased triple — see spec §capture. Both null
    // until the center pipe connects on activate.
    let captureHelper: CaptureHelper | null = null;
    let captureCenter: { shmName: string; maxBytes: number; channels: number } | null = null;

    const recording = createRawRecording({
      id: "recorder/disparity-scope",
      broker,
      rawPipes,
      compress,
      streams: () =>
        triple
          ? {
              "left-fovea": triple.leases.L.camera,
              center: triple.leases.C.camera,
              "right-fovea": triple.leases.R.camera,
            }
          : null,
      finished: (foveaPath) =>
        process.parentPort?.postMessage({ type: "recording:finished", path: foveaPath }),
      telemetry: (patch) => s.telemetry(patch),
    });
    const disposers = new DisposerBag();
    let lease: MotionLease | null = null;
    let calibration: LeaseCalibration | null = null;
    const calibrated = () => calibration?.ready ?? false;
    /** The two per-side template-match workers. */
    const workers: { L: VisionWorkerHandle | null; R: VisionWorkerHandle | null } = {
      L: null,
      R: null,
    };
    // General-purpose bricks composed on activate, retired via `disposers`
    // consumer-most-first (spec §topology).
    let stripSlice: SliceHandle | null = null;
    let tileSlice: SliceHandle | null = null;
    let stripScale: ScaleHandle | null = null;
    const needleScales: { L: ScaleHandle | null; R: ScaleHandle | null } = {
      L: null,
      R: null,
    };
    /** SGBM disparity + heatmap — PARKED until the renderer connects the heatmap
     *  pipe (spec §topology). */
    let stereo: StereoHandle | null = null;
    let stereoHeatmap: HeatmapHandle | null = null;
    /** Anaglyph / L-vs-R difference COMPOSITE brick — parked until the center
     *  view selects disparity/anaglyph; mode retuned from `state.view`. */
    let composite: CompositeHandle | null = null;
    /** Configured anaglyph L/R color arrangement (app config `anaglyph_style`),
     *  read at activate + watched live. Default RC until the read resolves. */
    let anaglyphStyle: AnaglyphStyle = DEFAULT_ANAGLYPH_STYLE;
    /** Wide (C) frame dims — the crop/scale geometry base (read once on activate). */
    let wide: Size = { width: 0, height: 0 };
    /** Fovea (L/R) source frame dims — the NEEDLE scale base when the measured
     *  magnification wins (see `needleGeometry` + spec §needle-geometry). */
    let fovea: Size = { width: 0, height: 0 };
    /** Match scale `s` commanded to the strip scaler — the divisor lifting match
     *  rects back to full-res strip-local px. */
    let stripScaleFactor = 1;
    /** Strip crop rect currently commanded (source/undistorted px). */
    let stripRect: Rect = { x: 0, y: 0, width: 0, height: 0 };
    /** Graph-visible PID node — holds the vergence controllers + override slot. */
    let pidNode: PidNodeHandle<PidReadout> | null = null;
    /** Per-eye native IMM bricks fed by the tracker; each `motion_out` feeds
     *  that eye's track while the tracker follows (spec §actuation). */
    const imm: Record<"L" | "R", ImmPredictor | null> = { L: null, R: null };
    /** The wide camera's undistorted pinhole, the IMM direction map. */
    let pinhole: Pinhole | null = null;
    /** The IMM bricks drive the tracks (spec §actuation). */
    let followingNatively = false;
    /** The DOF state last sent to the planner. */
    let command: PidReadout = { verge: 0, panX: 0, panY: 0, v_shift: 0 };
    let fault: { name: string; at: number; replans: number | null } | null = null;

    let windowStart = now();
    let lastStep = now();
    let status = "initializing";
    let lastGood: Point2d = ZERO;

    // --- chained tracker state (spec §tracker) ---
    /** Session-owned tracker thread on the C undistort chain. Engine is
     *  runtime-selectable (`state.tracker_type`), both drop-in (tracker-swap.ts). */
    let tk: KcfTracker | null = null;
    /** Tracker source pipe + graph node id — CONSTANT across a swap (no churn);
     *  both null while idle. */
    const trackerSrc: { pipe: string | null; node: string | null } = {
      pipe: null,
      node: null,
    };
    /** The tracker engine actually running — swap degrade fallback + dedupe. */
    let runningTrackerType: TrackerType = "hybrid";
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

    const shiftLim: [number, number] = [-SHIFT_LIMIT, SHIFT_LIMIT];
    function panParams(t: Tuning): PidParams {
      return { kp: t.pan[0], ki: t.pan[1], kd: t.pan[2], limits: shiftLim };
    }
    /** Retune the controllers from tuning (uniform {@link PidParams}) without
     *  disturbing the running integrators — `verge`'s baseline-derived limits
     *  are left intact (setParams only touches limits when passed). */
    function syncGains(t: Tuning): void {
      pan.setParams({ x: panParams(t), y: panParams(t) });
      verge.setParams({ kp: t.depth[0], ki: t.depth[1], kd: t.depth[2] });
      v_shift.setParams({
        kp: t.v_shift[0],
        ki: t.v_shift[1],
        kd: t.v_shift[2],
        limits: [-VSHIFT_LIMIT, VSHIFT_LIMIT],
      });
    }
    syncGains(s.state.tuning);

    /** Calibration-MEASURED fovea↔wide magnification (mean of both eyes when
     *  measured, a single eye's value when one is, null when neither). */
    function measuredMatchZoom(): number | null {
      if (!triple) return null;
      const { L, R } = triple.magnification;
      if (L !== null && R !== null) return (L + R) / 2;
      return L ?? R;
    }

    /** The per-triple stored optical zoom override (>0), else null — the middle
     *  tier of the magnification order (spec §magnification). */
    function tripleZoomOverride(): number | null {
      return triple?.zoomOverride ?? null;
    }

    /** Resolved match magnification under the resolution order (spec §magnification).
     *  Drives the match scale AND (via `Math.max(1, matchZoom())`) crop/search sizing. */
    function matchZoom(): number {
      return matchMagnification(measuredMatchZoom(), s.state.zoom, tripleZoomOverride());
    }

    /** The needle scaler's zoom + BASE DIMS, paired by the zoom's units —
     *  measured → fovea dims, nominal → center dims (spec §needle-geometry). The
     *  fovea branch is taken only when the measured tier WINS (by tier, not value). */
    function needleGeometry(): { zoom: number; base: Size } {
      const knob = s.state.zoom;
      const override = tripleZoomOverride();
      const measured = measuredMatchZoom();
      const zoom = matchMagnification(measured, knob, override);
      const knobWins = Number.isFinite(knob) && knob > 0;
      const overrideWins =
        !knobWins && override != null && Number.isFinite(override) && override > 0;
      const measuredWins =
        !knobWins &&
        !overrideWins &&
        measured != null &&
        Number.isFinite(measured) &&
        measured > 0;
      return { zoom, base: measuredWins ? fovea : wide };
    }

    function effectiveScale(): number {
      const ratio = Math.max(0, Math.min(1, s.state.tuning.scale));
      return 1 + (matchZoom() - 1) * ratio;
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
    // The session owns ALL sizing math; the match workers stay
    // geometry-free. Steering is reactive (applied on the producers' next frame).

    function clampToWide(r: Rect): Rect {
      const x = Math.max(0, Math.min(r.x, wide.width));
      const y = Math.max(0, Math.min(r.y, wide.height));
      return {
        x,
        y,
        width: Math.max(1, Math.min(r.width, wide.width - x)),
        height: Math.max(1, Math.min(r.height, wide.height - y)),
      };
    }

    /** The display center tile: `wide/zoom`, target-centered (the crop the
     *  `sliced` view shows). */
    function tileRect(): Rect {
      const z = Math.max(1, matchZoom()); // resolved zoom (Auto → measured)
      return clampToWide(
        RECT.fromCenter(s.state.target, {
          width: wide.width / z,
          height: wide.height / z,
        }),
      );
    }

    /** The match strip: the center tile expanded by `expand_x`/`expand_y`,
     *  target-centered. */
    function computeStripRect(): Rect {
      const z = Math.max(1, matchZoom()); // resolved zoom (Auto → measured)
      const t = s.state.tuning;
      return clampToWide(
        RECT.fromCenter(s.state.target, {
          width: (wide.width / z) * t.expand_x,
          height: (wide.height / z) * t.expand_y,
        }),
      );
    }

    /** Re-steer both slice crops to the current target/zoom/expansion. */
    function steerCrops(): void {
      if (!wide.width) return;
      tileSlice?.steer(tileRect());
      stripRect = computeStripRect();
      stripSlice?.steer(stripRect);
    }

    /** Retune the three scale nodes: strip ratio = the match scale `s` (both
     *  sides land at `s` px per wide px — CCOEFF matching is not scale-
     *  invariant), needles to the fovea's wide-frame footprint at `s`. */
    function retuneScalers(): void {
      if (!wide.width) return;
      const sF = effectiveScale();
      stripScaleFactor = sF;
      stripScale?.retune({ ratio: sF });
      const g = needleGeometry();
      const size = foveaTileSize({
        width: g.base.width,
        height: g.base.height,
        zoom: g.zoom,
        scale: sF,
      });
      const dsize = {
        width: Math.max(1, Math.round(size.width)),
        height: Math.max(1, Math.round(size.height)),
      };
      needleScales.L?.retune({ dsize });
      needleScales.R?.retune({ dsize });
    }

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
        composite?.retune(compositeParamsFor(view));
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

    /** Create a chained tracker of `type` on the current source pipe + node id.
     *  THROWS when no brick is attached (degradation path). */
    function createTrackerOfType(type: TrackerType): KcfTracker {
      const { pipe, node } = trackerSrc;
      if (!pipe || !node) throw new Error("tracker source not ready");
      return type === "kcf"
        ? createChainedTracker(pipe, node)
        : createChainedHybridTracker(pipe, node);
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

    /** HOT-SWAP the object-tracker engine mid-session (spec §tracker): release,
     *  re-create on the same source/node, resume + re-pipe kcf→imm, re-arm iff
     *  armed. Degrades to the previous engine on a factory throw. Sequencing in
     *  the pure `swapTracker`. */
    function performTrackerSwap(type: TrackerType): void {
      // Only meaningful while a tracker source exists (session active).
      if (!trackerSrc.pipe || !trackerSrc.node) return;
      const wasArmed = trackerArmed;
      const res = swapTracker(tk, type, runningTrackerType, wasArmed, {
        release: (old) => {
          releaseMeasureLinks(); // drop the old kcf → imm links first
          old.release(); // closes the async iterator → consumeTracker exits
          trackerActive = false;
          syncFollow();
        },
        create: (t) => createTrackerOfType(t),
        consume: (nt) => {
          pipeMeasurements(nt); // into the SAME imm bricks
          consumeWithHeartbeat(nt);
        },
        rearm: (nt) => {
          nt.arm(
            RECT.fromCenter(s.state.target, {
              width: s.state.kernel.w,
              height: s.state.kernel.h,
            }),
          );
          trackerArmed = true;
        },
      });
      tk = res.tracker;
      runningTrackerType = res.type;
      if (!res.ok) {
        console.error(
          `[disparity-scope] tracker '${type}' unavailable; kept '${res.type}'`,
        );
        // Never advertise a type that isn't running: pin the select to reality.
        if (res.type !== type) s.setState("tracker_type", res.type);
      }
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
              range: [shiftLim[0], shiftLim[1]],
            },
            panY: {
              get: () => pan.y.value,
              set: (v) => {
                pan.y.value = v;
              },
              range: [shiftLim[0], shiftLim[1]],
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

    type SideKey = "L" | "R";
    type SideMatch = {
      center: Point2d;
      score: number;
      seq: number;
      at: number;
      /** Trusted-time capture epoch (host-ns, the frame's `deviceTimestamp`;
       *  0 = unstamped) — the trigger-sync pair window keys on it. */
      epoch: number;
    };
    /** Latest result per side; the step runs when the arriving side completes a
     *  pair (seq ≥ the other's) — order-agnostic, ~once per strip frame. */
    const latestMatch: { L: SideMatch | null; R: SideMatch | null } = {
      L: null,
      R: null,
    };
    /** Highest PAIR seq (the older side's) already steered on — gates the
     *  control step to ONCE per pair. Without it the law ran twice per strip
     *  frame (each side's arrival re-paired with the other's held result), and
     *  the second run's near-zero dt turned any kd ≠ 0 into an unbounded
     *  `Δe/dt` kick (the auto-vergence kd explosion). */
    let lastSteppedSeq = -1;

    function onMatch(side: SideKey, r: VisionResult): void {
      const v = r.values as unknown as TemplateMatchValues;
      pidNode?.ingest(side === "L" ? "l" : "r"); // meter the match → pid edge
      // The correlation heatmap → this side's session frame channel.
      for (const f of r.frames)
        if (f.name === "match")
          s.frame(
            side === "L" ? "match_left" : "match_right",
            makeMat(new Uint8Array(f.buffer), [f.height, f.width], f.channels),
          );
      // Lift out of scaled-strip space (/s → full-res strip-local px) + the
      // frame's crop origin → absolute undistorted-wide px (spec §match-join).
      const sF = stripScaleFactor > 0 ? stripScaleFactor : 1;
      const rectFull = VEC.mul(v.rect, 1 / sF);
      const c = RECT.getCenter(rectFull);
      const m: SideMatch = {
        center: { x: v.origin.x + c.x, y: v.origin.y + c.y },
        score: v.score,
        seq: v.seq ?? 0,
        at: now(),
        epoch: v.deviceTimestamp ?? 0,
      };
      latestMatch[side] = m;
      s.telemetry(
        side === "L"
          ? { match_left: { rect: rectFull, score: v.score } }
          : { match_right: { rect: rectFull, score: v.score } },
      );
      const other = latestMatch[side === "L" ? "R" : "L"];
      if (!other || m.seq < other.seq) return; // pair incomplete — wait
      // Trigger-sync pair window (spec §trigger-sync): while ENGAGED, capture
      // epochs from different trigger slots must not pair — latest-wins
      // recovers on the next arrival (a one-sided drop self-heals). Free-run
      // (not engaged) never consults epochs.
      if (
        pairEpochGateTrips(
          triggerSync.engaged,
          triggerSync.minIntervalMs,
          m.epoch,
          other.epoch,
        )
      ) {
        status = "pair skew";
        return;
      }
      // A stale partner (spec §match-join) is treated as LOST: hold the pose.
      // The AGE bound scales to the trigger cadence while engaged.
      if (
        matchPartnerStale(
          { ageMs: now() - other.at, seqGap: m.seq - other.seq },
          matchStaleMsFor(triggerSync.engaged, triggerSync.minIntervalMs),
        )
      ) {
        status = "match stale";
        return;
      }
      // Center-tile marker for the guide overlay (strip-local full-res px,
      // anchored to THIS strip frame's origin so it stays aligned mid-steer).
      const z = Math.max(1, matchZoom()); // resolved zoom (Auto → measured)
      s.telemetry({
        match_center: {
          rect: RECT.fromCenter(VEC.sub(s.state.target, v.origin), {
            width: wide.width / z,
            height: wide.height / z,
          }),
        },
      });
      // One control step per PAIR (keyed by the older side's seq): in steady
      // state that lands on the completing arrival (both sides fresh) and skips
      // the half-updated re-pair the NEXT side's arrival would form. A lagging
      // partner still steers at the laggard's rate within the staleness bounds.
      const pairSeq = Math.min(m.seq, other.seq);
      if (pairSeq <= lastSteppedSeq) return;
      lastSteppedSeq = pairSeq;
      runControl({
        l: (side === "L" ? m : other).center,
        r: (side === "R" ? m : other).center,
        // (spec §control-law): the error pairs the matched centers with the
        // target AS OF the strip frame's capture epoch (its trusted
        // deviceTimestamp), not the target as of now — a moving target no
        // longer injects phantom error ∝ velocity × pipeline delay.
        target: targetAtEpoch(targetRing, v.deviceTimestamp, s.state.target),
        scores: {
          l: (side === "L" ? m : other).score,
          r: (side === "R" ? m : other).score,
        },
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
      if (!pidNode) return;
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

    /** Actions refused since their last acceptance: each reports once. */
    const refusedActions = new Set<string>();
    function runMotion(action: string, fn: (lease: MotionLease) => void): void {
      if (!lease) return;
      try {
        fn(lease);
        refusedActions.delete(action);
      } catch (error) {
        if (!refusedActions.has(action))
          report("disparity-scope", `${action} refused: ${(error as Error)?.message ?? error}`, "warning");
        refusedActions.add(action);
        const code = (error as { code?: unknown } | null)?.code;
        showFault(typeof code === "string" ? code : String((error as Error)?.message ?? error));
      }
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
      runMotion("Follow", (l) => {
        for (const eye of EYES) l.follow(eye, { track: TRACK[eye] });
      });
      following = !refusedActions.has("Follow");
      return following;
    }

    /** Point each lane at its track; again after a reconnect. A follow refused
     *  with the drivers off is checked against the resting profile's range:
     *  it is tried again once they are on, and on every steer after that. */
    function aim(): void {
      syncFollow();
      placeTracks(command);
      aimed = true;
      if (follow() || !lease) return;
      const l = lease;
      void l.energize().then(() => { if (lease === l && !following) follow(); }, () => {});
    }

    function showFault(name: string): void {
      fault = { name, at: now(), replans: acceptedPlans() };
      s.telemetry({ fault: name });
    }

    function onFault(f: LeaseFault): void {
      showFault(faultName(f));
    }

    function acceptedPlans(): number | null {
      return motionNode().probe()?.replans ?? null;
    }

    function expireFault(): void {
      if (!fault || (aimed && !following) || now() - fault.at < FAULT_HOLD_MS) return;
      const replans = acceptedPlans();
      if (fault.replans !== null && replans !== null && replans <= fault.replans) return;
      fault = null;
      s.telemetry({ fault: null });
    }

    /** Pose telemetry from the planner's modelled mirror. */
    function publishPose(): void {
      const pose = lease?.poseAt(hostNowNs());
      const side = (p: typeof pose, eye: "L" | "R"): Pos => {
        const e = eye === "L" ? p?.left : p?.right;
        const v = e?.mirror?.volts ?? e?.volts;
        return v ? { x: v.x, y: v.y } : { ...ORIGIN_POS };
      };
      const volt = { L: side(pose, "L"), R: side(pose, "R") };
      const conv = triple?.conv;
      const vergence = conv ? conv.V2A.L(volt.L).x - conv.V2A.R(volt.R).x : 0;
      // A2P.C throws on an uncalibrated wide camera (spec §teardown).
      const PX = (eye: "L" | "R"): Point2d =>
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
      if (!lease) return () => {};
      const held = lease;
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
      motion: () => lease,
      expose: exposePairs,
      poseReady: calibrated,
      intent: () => s.state.trigger_sync,
      now,
      publish: patch => s.telemetry(patch),
    });

    // --- lifecycle --------------------------------------------------------

    /** Connect a pipe by id (refcount++ consumer gate) and return its worker
     *  `PipeInput` under `role`; registers the `disconnect` on `disposers`.
     *  Connecting the shared strip twice is fine — refcounted. */
    function connectPipe(role: string, pipeId: string): PipeInput {
      const handle = broker.connect(pipeId);
      disposers.add(() => broker.disconnect(pipeId));
      const { width, height, channels, bytesPerFrame, maxBytes } = handle.spec;
      return {
        role,
        shmName: handle.shmName,
        width,
        height,
        channels,
        bytesPerFrame: maxBytes ?? bytesPerFrame,
      };
    }

    async function activateSession(scope: ResourceScope): Promise<void> {
      // Reset the activity/control clocks per activation (spec §freeze-window:
      // session-creation clocks left a late re-entry frozen before frame one).
      // The progress monitor's steps stay FROZEN at the step an early-return
      // died on; idle's `disposers.dispose()` clears them.
      windowStart = now();
      lastStep = now();
      lastSteppedSeq = -1;
      triggerSync.setActive(true);

      // Seed the capture-epoch ring so frames captured before the first target
      // write still resolve to the target in effect at activation.
      targetRing.length = 0;
      recordTarget(
        targetRing,
        { t: Number(hostNowNs()), target: s.state.target },
        TARGET_RING_CAP,
      );
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "undistort", label: "Loading calibration" },
        { id: "pipeline", label: "Building vision pipeline" },
        { id: "tracker", label: "Starting tracker" },
        { id: "controller", label: "Wiring controllers" },
      ]);
      // Every await precedes the first resource, so a cancellation never strands
      // a half-built graph.
      const [legacyCfg, style] = await Promise.all([
        read<{ baseline_distance_mm?: number }>(["config"], {}),
        readAnaglyphStyle(),
      ]);
      if (scope.cancelled) return;
      monitor.start("lease");
      const t = await acquireTriple(s, scope.signal);
      if (!t) return; // frozen at "Leasing cameras" — honest (contention/fail)
      if (scope.cancelled) {
        releaseLeases(t);
        return;
      }
      monitor.done("lease");
      triple = t;
      publishSerials(t.leases, disposers, s);

      // Per-triple baseline: `baseline_mm`, else legacy
      // `baseline_distance_mm`, else 200 (`resolveBaseline`). Activate-time only
      // (a Settings edit applies on the next start). Set state (renderer slider)
      // AND the verge limit directly (the `baseline` watch may not fire on a
      // server-side write).
      const resolvedBaseline = resolveBaseline(t.baselineMm, legacyCfg.baseline_distance_mm);
      s.setState("baseline", resolvedBaseline);
      // setLimits, NOT `.limits =` — the integral clamp aliases the construction
      // array, so a bare replace leaves the command clamped to 200 mm (spec §teardown).
      verge.setLimits([0, distanceToVerge(VERGE_MIN_DISTANCE_MM, resolvedBaseline)]);

      monitor.start("undistort");

      // Advertise the three undistort pipes (spec §topology): C = intrinsic,
      // L/R = homography (linked to the mirror pose). Producer retirers are added once
      // the kernel inputs connect (FIFO teardown; spec §teardown).
      const undistortIds: Record<"L" | "C" | "R", string | null> = {
        L: null,
        C: null,
        R: null,
      };
      const retirers: (() => void)[] = [];
      const unlinkPose: Partial<Record<"L" | "R", () => void>> = {};
      if (t.undistort) {
        const idC = advertiseUndistortPipe(
          undistortSeam,
          t.leases.C.camera,
          t.undistort.calibration,
        );
        undistortIds.C = idC;
        retirers.push(() => retireUndistortPipe(undistortSeam, idC));
      }
      for (const side of ["L", "R"] as const) {
        const pipeId = advertiseHomographyUndistortPipe(
          undistortSeam,
          t.leases[side].camera,
        );
        undistortIds[side] = pipeId;
        retirers.push(() => {
          unlinkPose[side]?.();
          retireUndistortPipe(undistortSeam, pipeId);
        });
      }

      monitor.done("undistort");

      monitor.start("pipeline");
      // Compose the split pipeline on the C source (spec §topology): slice →
      // scale → template-match ×2. C falls back to the raw convert pipe on an
      // uncalibrated wide camera (control then holds "no calibration").
      const serialC = t.leases.C.camera.serial;
      const cSourceId = undistortIds.C ?? nodeId.convert(serialC);
      trackerSrc.pipe = cSourceId; // hot-swap re-creates on this same source
      const camC = t.leases.C.camera;
      wide = {
        width: camC.getFeatureInt("Width"),
        height: camC.getFeatureInt("Height"),
      };
      // Fovea source dims for the needle scale base — read from L (L/R share a
      // model/resolution on the Duo; spec §needle-geometry).
      fovea = {
        width: t.leases.L.camera.getFeatureInt("Width"),
        height: t.leases.L.camera.getFeatureInt("Height"),
      };
      s.telemetry({ size: { ...wide } });

      // SLICE nodes: match strip + display center tile, live-steered by
      // `steerCrops`. Max footprint = the full frame (zoom → 1).
      stripRect = computeStripRect();
      stripSlice = createSlicePipe(
        sliceSeam,
        cSourceId,
        nodeId.slice(serialC, "scope-strip"),
        { rect: stripRect, maxWidth: wide.width, maxHeight: wide.height },
      );
      tileSlice = createSlicePipe(
        sliceSeam,
        cSourceId,
        nodeId.slice(serialC, "scope-tile"),
        { rect: tileRect(), maxWidth: wide.width, maxHeight: wide.height },
      );

      // SCALE nodes: strip at ratio `s` (meeting the demagnified
      // fovea tiles at the same pixel scale), one needle per fovea at the tile
      // dsize. Strip max = 2× frame; extremes clamp natively.
      stripScaleFactor = effectiveScale();
      stripScale = createScalePipe(
        scaleSeam,
        stripSlice.pipeId,
        nodeId.scale(stripSlice.pipeId, "match"),
        {
          params: { ratio: stripScaleFactor },
          maxWidth: wide.width * 2,
          maxHeight: wide.height * 2,
        },
      );
      const g0 = needleGeometry();
      const tile0 = foveaTileSize({
        width: g0.base.width,
        height: g0.base.height,
        zoom: g0.zoom,
        scale: stripScaleFactor,
      });
      const dsize0 = {
        width: Math.max(1, Math.round(tile0.width)),
        height: Math.max(1, Math.round(tile0.height)),
      };
      // The NEEDLE scaler source is the RAW fovea CONVERT pipe, NOT the L/R
      // homography-undistort pipe — else the warp's ÷magnification and the
      // needle scaler's double up (the too-small-needle defect; spec §needle-geometry).
      const needleSources: Record<"L" | "R", string> = {
        L: nodeId.convert(t.leases.L.camera.serial),
        R: nodeId.convert(t.leases.R.camera.serial),
      };
      for (const side of ["L", "R"] as const) {
        const cam = t.leases[side].camera;
        needleScales[side] = createScalePipe(
          scaleSeam,
          needleSources[side],
          nodeId.scale(needleSources[side], "scope-needle"),
          {
            params: { dsize: dsize0 },
            maxWidth: cam.getFeatureInt("Width"),
            maxHeight: cam.getFeatureInt("Height"),
          },
        );
      }

      // The L/R homography-warped undistort pipes — the wide-aligned sources
      // the STEREO + COMPOSITE bricks want (NOT the needle source; spec
      // §needle-geometry). Convert fallback on an uncalibrated fovea cam.
      const warpedSources: Record<"L" | "R", string> = {
        L: undistortIds.L ?? nodeId.convert(t.leases.L.camera.serial),
        R: undistortIds.R ?? nodeId.convert(t.leases.R.camera.serial),
      };

      // STEREO SGBM + HEATMAP (spec §topology): the center view's "SGBM
      // Disparity" option, parked until the renderer connects the heatmap pipe.
      // Ring is left-frame-sized; the emitted map may be at the brick's match scale.
      const camL = t.leases.L.camera;
      const stereoDims = {
        maxWidth: camL.getFeatureInt("Width"),
        maxHeight: camL.getFeatureInt("Height"),
      };
      stereo = createStereoPipe(
        stereoSeam,
        warpedSources.L,
        warpedSources.R,
        nodeId.stereo("scope"),
        {
          ...stereoDims,
          // Fixed symmetric −256…+255 window: foveated gaze makes disparity
          // SIGNED; a 0…+128 window matches garbage.
          params: SIGNED_DISPARITY_WINDOW,
        },
      );
      stereoHeatmap = createHeatmapPipe(
        heatmapSeam,
        stereo.pipeId,
        nodeId.heatmap(stereo.pipeId, "view"),
        {
          ...stereoDims,
          // Normalization PINNED to the −256…+255 window: per-frame auto
          // min/max locks onto the invalid marker (≈ −257) and washes the view
          // out; pinned, invalids clamp to the floor color.
          params: SIGNED_DISPARITY_HEATMAP_RANGE,
        },
      );

      // COMPOSITE (spec §topology): the center view's "Disparity (L v.s. R)" and
      // "Anaglyph" options, parked until the renderer connects it; mode retuned
      // from `state.view` below. The configured anaglyph style for the initial
      // attach, then watched for LIVE retunes (deduped, disposed on idle).
      anaglyphStyle = style;
      composite = createCompositePipe(
        compositeSeam,
        warpedSources.L,
        warpedSources.R,
        nodeId.stereo("composite"),
        { ...stereoDims, params: compositeParamsFor(s.state.view) },
      );
      syncCompositeMode(s.state.view);
      disposers.add(
        subscribeAnaglyphStyle((style) => {
          anaglyphStyle = style;
          syncCompositeMode(s.state.view); // live retune iff a composite view is up
        }, anaglyphStyle),
      );

      // Worker inputs: pre-sized needle + the SHARED pre-sized strip (refcount++
      // per connect keeps the whole slice/scale/undistort chain awake).
      const matchInputs: Record<"L" | "R", PipeInput[]> = {
        L: [
          connectPipe("needle", needleScales.L!.pipeId),
          connectPipe("haystack", stripScale.pipeId),
        ],
        R: [
          connectPipe("needle", needleScales.R!.pipeId),
          connectPipe("haystack", stripScale.pipeId),
        ],
      };

      monitor.done("pipeline");

      monitor.start("tracker");
      // The chained tracker on its OWN native thread, tapping the same C
      // brick the kernel reads (spec §tracker). Disposer added HERE so the tap
      // detaches before the brick dies (FIFO teardown; spec §teardown).
      const kcfId = nodeId.undistortKcf(serialC);
      const immIds = {
        L: nodeId.win("disparity-scope", "imm", "L"),
        R: nodeId.win("disparity-scope", "imm", "R"),
      } as const;
      trackerSrc.node = kcfId; // hot-swap re-creates on this same node id
      try {
        tk = createTrackerOfType(s.state.tracker_type);
        runningTrackerType = s.state.tracker_type;
      } catch (e) {
        // No brick on the pipe — degrade to pointer-only targeting.
        console.error("[disparity-scope] chained tracker unavailable:", e);
        tk = null;
      }
      if (tk) {
        disposers.add(() => {
          releaseMeasureLinks();
          tk?.release(); // closes the async iterator → consumeTracker exits
          tk = null;
          trackerArmed = false;
          trackerActive = false;
        });
        // One IMM brick per eye, both fed by the tracker over native port
        // links; each brick's `motion_out` feeds that eye's track (spec
        // §actuation). Only the tracks are consumed, so predictions run at
        // the slowest rate.
        for (const eye of EYES) {
          imm[eye] = createImmPredictor({ rateHz: IMM_PREDICTION_RATE_HZ, name: immIds[eye] });
        }
        disposers.add(() => {
          for (const eye of EYES) {
            imm[eye]?.release();
            imm[eye] = null;
          }
        });
        pipeMeasurements(tk);
        // JS keeps its own tracker consumption (pid target + crops +
        // telemetry); the pid reads RAW results (spec §actuation).
        consumeWithHeartbeat(tk);
      }

      monitor.done("tracker");

      monitor.start("controller");
      // Producer teardown, consumer-most first (FIFO; spec §teardown): scalers →
      // slices → undistort bricks (each unlinked from its pose first).
      disposers.add(() => {
        stripScale?.retire();
        stripScale = null;
        needleScales.L?.retire();
        needleScales.R?.retire();
        needleScales.L = needleScales.R = null;
      });
      disposers.add(() => {
        stripSlice?.retire();
        tileSlice?.retire();
        stripSlice = tileSlice = null;
      });
      // Retire heatmap → stereo → composite before the undistort retirers below.
      disposers.add(() => {
        stereoHeatmap?.retire();
        stereoHeatmap = null;
        stereo?.retire();
        stereo = null;
        composite?.retire();
        composite = null;
      });
      for (const retire of retirers) disposers.add(retire);

      const pidId = nodeId.win("disparity-scope", "pid");
      const motionStream = { kind: "analysis", schema: "motion" } as const;
      const rgba = { kind: "frame", pixelFormat: "RGBA8", dtype: "U8" } as const; // honest RGBA8
      const analysis = { kind: "analysis", schema: "template-match" } as const;
      const matchIds = {
        L: nodeId.win("disparity-scope", "match", "L"),
        R: nodeId.win("disparity-scope", "match", "R"),
      } as const;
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
            pipes: matchInputs[side],
            params: { kind: "template-match", emitHeatmap: false },
            meterName: matchIds[side],
          },
          (r) => onMatch(side, r),
        );
      }
      disposers.add(s.onFrameInterestChange(syncHeatmapInterest));
      syncHeatmapInterest(); // a debugger already open declared interest early
      disposers.add(
        registerGraphWiring({
          // DISPLAY-ONLY: label the leased triple by role (L/C/R) in the profiler
          // (ids stay serial-keyed).
          roles: {
            [t.leases.L.camera.serial]: "L",
            [t.leases.C.camera.serial]: "C",
            [t.leases.R.camera.serial]: "R",
          },
          nodes: [
            ...(["L", "R"] as const).map((side) => ({
              id: matchIds[side],
              kind: "template-match",
              owner: "win/disparity-scope",
              output: analysis,
              transport: "worker" as const,
            })),
            // Neither the tracker nor the IMM bricks self-report their NODE
            // rows, so the session registers them. Their measurement edges
            // self-register via the native port links.
            ...(tk
              ? [
                  {
                    id: kcfId,
                    kind: "kcf",
                    owner: "win/disparity-scope",
                    output: { kind: "track" } as const,
                    transport: "native" as const,
                  },
                ]
              : []),
            ...EYES.filter((eye) => imm[eye]).map((eye) => ({
              id: immIds[eye],
              kind: "imm",
              owner: "win/disparity-scope",
              output: motionStream,
              transport: "native" as const,
            })),
          ],
          edges: [
            ...(["L", "R"] as const).flatMap((side) => [
              {
                from: needleScales[side]!.pipeId,
                to: matchIds[side],
                port: "needle",
                type: rgba,
              },
              {
                from: stripScale!.pipeId,
                to: matchIds[side],
                port: "haystack",
                type: rgba,
              },
            ]),
            ...(tk ? [{ from: cSourceId, to: kcfId, port: "C", type: rgba }] : []),
            ...EYES.filter((eye) => imm[eye]).flatMap((eye) => [
              { from: pidId, to: immIds[eye], port: "pid", type: { kind: "analysis", schema: "pid" } as const },
              { from: immIds[eye], to: nodeId.controller(), port: `track ${eye}`, type: motionStream },
            ]),
          ],
        }),
      );
      // The tracker + imm bricks self-meter under their node ids — probe both
      // out-of-loop so their stats fold onto each node's badge.
      if (tk) {
        disposers.add(
          registerNativeProbe(
            (): Record<string, WorkloadSnapshot> =>
              tk ? { [kcfId]: trackerWorkload(kcfId, tk.probe()) } : {},
          ),
        );
      }
      for (const eye of EYES) {
        const id = immIds[eye];
        disposers.add(
          registerNativeProbe((): Record<string, WorkloadSnapshot> => {
            const brick = imm[eye];
            return brick ? { [id]: trackerWorkload(id, brick.probe()) } : {};
          }),
        );
      }

      // The PID node — the app-specific JOIN (spec §match-join): match L/R + the
      // tracker's RAW target converge here, producing the DOF command at the
      // pair rate. `createPidNode` owns its own graph registration.
      pidNode = createPidNode<PidReadout>({
        id: pidId,
        kind: "pid",
        owner: "win/disparity-scope",
        inputs: [
          { from: matchIds.L, port: "l" },
          { from: matchIds.R, port: "r" },
          // kcf → pid: pid reads RAW tracker results, not imm predictions (spec §actuation).
          ...(tk ? [{ from: kcfId, port: "target" }] : []),
        ],
        outputs: [{ to: nodeId.controller(), port: "pid" }],
        controllers: { pan, verge, v_shift },
        seed: seedFromOverride,
      });
      disposers.add(() => {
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
      lease = motionNode().acquire("disparity-scope");
      disposers.add(lease.onFault(onFault));
      for (const eye of EYES) unlinkPose[eye] = lease.linkPose(eye, undistortIds[eye]!);
      for (const eye of EYES) {
        const brick = imm[eye];
        if (brick) lease.attachTrackSource(TRACK[eye], brick);
      }
      if (t.undistort)
        calibration = keepLeaseCalibrated({
          owner: "disparity-scope",
          lease,
          triple: t,
          aim,
          adjust: (c) => ({ ...c, geometry: { ...c.geometry, baselineMm: s.state.baseline } }),
        });
      steer();
      calibration?.refresh();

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
          calibration?.refresh();
          publishPose();
          expireFault();
        }, VOLT_TELEMETRY_INTERVAL_MS);
        disposers.add(() => clearInterval(timer));
      }
      // Auto-follow was left on: arm the fresh tracker at the current target.
      if (s.state.tracker_enabled) armTracker(s.state.target);

      // --- capture (spec §capture) -------------------------------------------
      // Persistent capture-center pipe (refcount++ keeps the producer live for
      // the worker's one-shot read), then the idle capture node over the triple.
      const capCenter = connectPipe("cap-center", cSourceId);
      captureCenter = {
        shmName: capCenter.shmName,
        maxBytes: capCenter.bytesPerFrame,
        channels: capCenter.channels,
      };
      disposers.add(() => {
        captureCenter = null;
      });
      captureHelper = createCaptureHelper({
        id: nodeId.win("disparity-scope", "capture"),
        broker,
        rawPipes,
        graphInputs: {
          left: `camera/${t.leases.L.camera.serial}/raw`,
          right: `camera/${t.leases.R.camera.serial}/raw`,
          center: cSourceId,
        },
        cameras: () =>
          triple ? { left: triple.leases.L.camera, right: triple.leases.R.camera } : null,
        centerPipe: () => captureCenter,
        snapshot: (reset, indexed) =>
          triple
            ? rawTripleShot({
                reset,
                indexed,
                stackCount: 5,
                note: "disparity-scope: raw stacks, no per-shot mirror pose (no wrap)",
              })
            : null,
        recordingActive: () => recording.active,
        telemetry: (patch) => s.telemetry(patch),
      });
      captureHelper.build();

      // Surface the measured magnification + per-triple zoom override (both
      // null-able, constant per activation) so the UI names the actual match scale.
      s.telemetry({
        ready: true,
        // `ready` alone is NOT a calibration signal — an uncalibrated triple
        // completes setup on the convert fallback (control holds "no
        // calibration"). Auto-tune gates on THIS instead.
        calibrated: !!t.undistort,
        match_magnification: measuredMatchZoom(),
        zoom_override: tripleZoomOverride(),
      });
      monitor.done("controller");
      monitor.complete(); // spin-up finished — clear the overlay
    }

    async function idleSession(): Promise<void> {
      // Silent auto-tune discard (spec §autotune): the graph is going away, so
      // skip the restore/push path (transports may already be closing) but
      // resync the live controllers from persisted tuning — temp candidate
      // gains must never leak into the next activation.
      if (autotuneRun) {
        tuneEpoch++; // stale run callbacks become no-ops
        autotuneRun = null;
        preTune = null;
        syncGains(s.state.tuning);
      }
      // Trigger-sync back to free-run FIRST — `disableHardwareTrigger` rides
      // `lease.reconfigure`, so it MUST complete before `releaseLeases` below
      // (spec §trigger-sync). Intent stays latched for the next activation;
      // the engage gate closes so the still-armed retry timer can't re-engage
      // mid-teardown.
      triggerSync.setActive(false);
      await guardedAsync("disparity-scope", () => triggerSync.stop());
      // Finalize an in-flight recording next, while the cameras are still leased
      // (spec §teardown); covers the forced dispose busy() refuses.
      await guardedAsync("disparity-scope", () => recording.stop());
      // Drain any in-flight capture shot before the center pipe/leases release.
      const helper = captureHelper;
      await guardedAsync("disparity-scope", async () => {
        await helper?.activeCapture;
        await helper?.stop();
      });
      captureHelper = null;
      captureCenter = null;
      const cal = calibration;
      calibration = null;
      guarded("disparity-scope", () => cal?.dispose());
      const held = lease;
      lease = null;
      aimed = following = false;
      await held?.release();
      followingNatively = false;
      pinhole = null;
      command = { verge: 0, panX: 0, panY: 0, v_shift: 0 };
      fault = null;
      // Terminate both match workers before disconnect (no reads after the gate).
      workers.L?.terminate();
      workers.R?.terminate();
      workers.L = workers.R = null;
      latestMatch.L = latestMatch.R = null;
      lastSteppedSeq = -1; // fresh workers restart their seq counters
      targetRing.length = 0; // re-seeded on the next activate
      trackerActive = false;
      dragging = false;
      overriddenTele = false;
      // Tracker source/link/pending-swap cleared (their disposers run below).
      trackerSrc.pipe = trackerSrc.node = null;
      pendingTrackerType = null;
      guarded("disparity-scope", () => disposers.dispose()); // FIFO teardown — spec §teardown

      publishOverride(); // pidNode is now null → released state
      releaseLeases(triple);
      triple = null;
      status = "initializing";
      wide = { width: 0, height: 0 };
      fovea = { width: 0, height: 0 };
      stripScaleFactor = 1;
      // The transition latches must reset with the telemetry, or an identical
      // value after re-activation would be suppressed forever.

      lastPausedTele = false;
      s.resetTelemetry([
        "ready",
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
            if (pendingTrackerType && pendingTrackerType !== runningTrackerType) {
              performTrackerSwap(pendingTrackerType);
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
        // Capture — forward to the shared helper (guards live inside it).
        async quickCapture({ path, preview }) {
          if (!captureHelper) throw new Error("Capture not ready");
          return captureHelper.quickCapture(path, preview);
        },
        async captureShot({ tag }) {
          if (!captureHelper) throw new Error("Capture not ready");
          await captureHelper.captureShot(tag);
        },
        async getCapturePreview({ resource, index }) {
          return captureHelper ? captureHelper.getPreview(resource, index) : null;
        },
        async saveCapture({ path, format }) {
          await captureHelper?.save(path, format);
        },
        async discardCapture() {
          await captureHelper?.discard();
        },
        async startRecording({ path }) {
          // Exclusivity (spec §capture): no recording while a capture shot holds
          // the shared raw pipes.
          if (captureHelper?.capturing) return false;
          return recording.start(path);
        },
        async stopRecording() {
          await recording.stop();
        },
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
          if (!trackerSrc.pipe) return; // idle — activate will read state
          if (type === runningTrackerType) {
            pendingTrackerType = null; // a stray re-select of the live type
            return;
          }
          if (dragging) {
            pendingTrackerType = type; // apply on pointer-up
            return;
          }
          performTrackerSwap(type);
        },
      },
      async activate(scope) {
        scope.defer(idleSession);
        await activateSession(scope);
      },
      busy() {
        // Drain refusal: never force-drain mid-recording or mid-capture.
        if (captureHelper?.capturing) return "capture in progress";
        if (recording.active) return "recording in progress";
        return null;
      },
    };
  });
}
