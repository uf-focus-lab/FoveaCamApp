// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MirrorLink session — a calibrated L/C/R triple whose two fovea mirrors trace
// a periodic SCAN PATTERN (ring / sawtooth / snake) around a hand-aimed center.
// Each eye streams its pattern through the motion node; the fovea exposures
// are timed triggers at fixed offsets from the eye's phase anchor. Behavior
// spec: docs/spec/application/mirror-link.md.

import { zigzagMetadata } from "./raster-timing";
import { OpticalLock, phaseSamplingPlan } from "./optical-lock";
import { createRasterStackPipe, type RasterStackPipeSeam } from "@orchestrator/raster-stack-pipe";
import { createAlternatingPipe, type AlternatingPipeSeam } from "@orchestrator/alternating-pipe";
import type { Brick } from "@orchestrator/brick";
import { captureJsonReplacer } from "@lib/capture-preview";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import type { DecoderInspection, DecoderInspectionRequest } from "@lib/decoder-inspection";
import { samePsfSelection } from "@lib/decoder-psf";
import { writeFramePng } from "@orchestrator/frame-png";
import { createCheckerCollections, type CheckerCollectionSource } from "./checker-collections";
import { createDecoders } from "./decoders";
import { type ServerSession } from "@orchestrator/runtime";
import {
  defineResourceSession,
  type ResourceScope,
} from "@orchestrator/resource-session";
import {
  acquireTriple,
  loadIntrinsic,
  type CalibratedTriple,
} from "@orchestrator/calibration";
import { registerGraphWiring } from "@orchestrator/graph-topology";
import { motionNode, type LeaseFault } from "@orchestrator/motion-node";
import { endsPrograms, openMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { MotionStatusError, statusOf, statusView, type MotionStatus, type StatusView } from "@lib/motion-status";
import {
  DisposerBag,
  publishSerials,
  releaseLeases,
} from "@orchestrator/session-resources";
import {
  radians,
  VOLT_TELEMETRY_INTERVAL_MS,
} from "@orchestrator/fovea-pipeline";
import { guarded, report } from "@orchestrator/diagnostics";
import { watchStreamFaults } from "@orchestrator/stream-faults";
import type { StreamFaults } from "@lib/orchestrator/stream-faults";
import { read, update } from "@orchestrator/store-hub";
import { persistKeys, same, stateKeys } from "@orchestrator/persist-keys";
import type { LinearDecoderAlgorithm } from "@lib/chip-grid";
import {
  MIRROR_LINK_PREFERENCES,
  normalizeDisplayProfile,
  readAlgorithms,
  readBool,
  readCheckerCapture,
  readDisplayProfiles,
  readScanProfiles,
  readZigzagManual,
  validGain,
  ZIGZAG_AMPLITUDE_KEYS,
  type ZigzagAmplitudeManual,
} from "./preferences";
import { defaultScanAmplitude, defaultZigzagAmplitude, maximumScanAmplitude, verticalScanFov } from "./amplitude";
import { clampScanProfileHz, scanMaxHz } from "./scan-controls";
import { clampAutoVergenceTimeout } from "./vergence-timeout";
import {
  appliedScan,
  keepWindows,
  sameTiming,
  eyeScanPlan,
  flownPath,
  nextSlotNs,
  exposedSpan,
  nominalScan,
  planPath,
  refusalFor,
  scanProgram,
  scanScope,
  scanWindowPaths,
  type AppliedScan,
  type EyeScanPlan,
} from "./scan-program";
import { scanResidual } from "./residual";
import {
  advertiseHomographyUndistortPipe,
  advertiseUndistortPipe,
  retireUndistortPipe,
  type UndistortPipeSeam,
} from "@orchestrator/undistort-pipe";
import { pushHomography } from "core/Aravis";
import type { ExposureRecord, ScanPhase } from "core/Motion";
import { createRawRecording } from "@orchestrator/raw-recording";
import { captureAccessories } from "@orchestrator/accessories";
import { connectorSaveDirectory } from "@orchestrator/save-directory";
import { ConnectorError } from "@lib/connector/types";
import { createConnectorCommands } from "./connector-commands";
import {
  CAPTURE_RING_DEPTH,
  createCaptureHelper,
  rawTripleShot,
  type CaptureHelper,
} from "@orchestrator/capture-helper";
import { captureRecordBusy, captureRecordCommands } from "@orchestrator/triple-app";
import type { CaptureShot } from "@orchestrator/capture-node";
import type { Serializable } from "@lib/orchestrator/protocol";
import {
  createVisionWorker,
  type VisionWorkerHandle,
} from "@orchestrator/vision-worker-host";
import {
  visionPipeInput,
  type PipeInput,
  type VisionResult,
} from "@orchestrator/vision-worker-protocol";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { PipeSpec } from "@lib/orchestrator/pipe-contract";
import { leasePipe, type PipeBroker, type PipeLease } from "@orchestrator/pipe-session";
import { rawPipeSpec, type RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import { cameraPipeSpec, type CameraLease } from "@orchestrator/registry";
import { createTriggerOpChain } from "@lib/trigger-sync";
import {
  deriveFoveaIntrinsics,
  distanceToVerge,
  vergeToDistance,
  fixation,
} from "@lib/stereo";
import {
  createPidNode,
  outputOf,
  type PidNodeHandle,
} from "@orchestrator/pid-node";
import {
  createSlicePipe,
  type SliceHandle,
  type SlicePipeSeam,
} from "@orchestrator/slice-pipe";
import type { ScaleHandle, ScalePipeSeam } from "@orchestrator/scale-pipe";
import {
  recordTarget,
  seedVergence,
  stepVergence,
  targetAtEpoch,
  type ScopeProjection,
  type TargetSample,
  type VergenceControllers,
  type VergenceSeed,
} from "@lib/vergence/vergence";
import { createMatchVergence } from "@lib/vergence/match-loop";
import { createNeedleScale, createStripScale, matchNodeIds, matchWiring } from "@orchestrator/match-chain";
import {
  SHIFT_LIMIT_DEG,
  VERGE_MIN_DISTANCE_MM,
  VSHIFT_LIMIT_DEG,
} from "@lib/vergence/tuning";
import type { TemplateMatchValues } from "@orchestrator/template-match-kernel";
import { hostNowNs } from "@orchestrator/time-align";
import { PID, PID2D } from "@lib/pid";
import { deg } from "@lib/util/math";
import { errorLine } from "@lib/util/errors";
import { usToNs } from "@lib/util/time";
import type { Point2d, Rect, Size } from "core/Geometry";
import { EYES, type Eye, type Pos } from "@lib/eyes";
import {
  MAX_CHECKER_SAMPLES,
  mirrorLink,
  type ScanMode,
  type EyeDisplayProfile,
  type EyeDisplayPatch,
  type DecoderKind,
  type MotionTelemetry,
  type ScanProfile,
  type ScanRefusal,
  type ScanTelemetry,
} from "./contract";
import {
  SCAN_MODES,
  normalizeScanProfile,
  scanProfileFromState,
  splitScanProfiles,
  SCAN_PROFILE_KEYS,
  isScanMode,
  normalizeAxisDeg,
  SCAN_AMP_RANGE,
  SCAN_RATIO_RANGE,
  scanAngles,
  normalizeScanPhase,
  clampWindow,
  sameWindowValue,
  WINDOW_MAX,
} from "./scan";
import {
  exposureFeasibility,
  readoutSpacingUs,
  UNKNOWN_LIMITS,
  type TimingLimits,
  type TriggeredTiming,
} from "@lib/camera-timing";
import {
  applyGain,
  intersectRanges,
  restoreGain,
  snapshotGain,
  type GainSnapshot,
} from "./gain";
import { cameraSettingsRestored, holdTriggeredCameras, recordCameraSettings, type TriggeredHold } from "@orchestrator/camera-settings";

type EyeAngles = { l: Point2d; r: Point2d };

/** A window from whatever a client wrote, clamped (spec §exposure-windows). */
const windowFrom = (v: unknown): [number, number] =>
  Array.isArray(v) && v.length === 2
    ? clampWindow([Number(v[0]), Number(v[1])])
    : [0, WINDOW_MAX];

/** Points per drawn scan path. */
const SCAN_PATH_SAMPLES = 48;

/** Live replan throttle: at most one replan per this, latest geometry wins. */
const REPLACE_INTERVAL_MS = 33;
/** An edit is over this long after its last change: the scan then takes its own turns and windows. */
const SETTLE_MS = 300;
/** The drawn geometry is published at most 30 times a second. */
const DRAW_INTERVAL_MS = 33;
/** A search for a scan's turns shorter than this is not shown. */
const PREPARING_AFTER_MS = 150;

/** Phase reference lead: the first program must reach the controller before
 *  its phase zero. */
const START_LEAD_NS = 30_000_000n;

/** Earliest a new repeating exposure opens after it is requested. */
const EXPOSE_LEAD_NS = 10_000_000n;
/** Allowance for the spread of frame timestamps around the exposure end. */
const FRAME_STAMP_MARGIN_NS = 500_000n;

/** This many periods in a row without an OK exposure, none of them during an
 *  edit, warn once per run: at 50 Hz, longer than the 150 ms the motion stream
 *  rides out on its own, so only a missing trigger or strobe lasts. */
const NO_OK_PERIODS = 10;
const gainSettings = ({ gain, gain_auto }: { gain: number; gain_auto?: "Off" | "Once" | "Continuous" }) => ({ gain, gain_auto });


/** Physical saturation limits for the vergence DOF, in radians. */
const SHIFT_LIMIT = radians(SHIFT_LIMIT_DEG);
const VSHIFT_LIMIT = radians(VSHIFT_LIMIT_DEG);
/** Capture-epoch target ring capacity + the control-dt cap in frame-units. */
const TARGET_RING_CAP = 256;
const DT_MAX_FRAMES = 4;
/** `seedVergence`'s parallel-ray guard (spec §seed-space). */
const SEED_PARALLEL_EPS = 1e-9;
/** Below this a `verge`/`shift` write is the loop's own mirror, not a slider move. */
const DOF_EPS = 1e-9;

export default function mirrorLinkSession(
  broker: PipeBroker,
  undistortSeam: UndistortPipeSeam,
  rawPipes: RawPipeRegistry,
  sliceSeam: SlicePipeSeam,
  scaleSeam: ScalePipeSeam,
  compressSeam?: CompressPipeSeam,
  alternatingSeam?: AlternatingPipeSeam,
  rasterStackSeam?: RasterStackPipeSeam,
): ServerSession<typeof mirrorLink> & { closeCheckerCollections(): Promise<void> } {
  let closeCheckerCollections!: () => Promise<void>;
  const session = defineResourceSession("mirror-link", mirrorLink, (s) => {
    let triple: CalibratedTriple | null = null;

    const now = () => performance.now();

    // Scan CENTER — always whatever `steer` last set (spec §targeting).
    let target: Point2d = { x: 0, y: 0 };
    let targetAngle: Point2d = { x: 0, y: 0 };

    // --- the vergence DOF (spec §targeting) --------------------------------
    // The loop's three constrained DOF, all in MEASUREMENT-derivative mode
    // (spec disparity-scope §control-law). They are the SINGLE authority for
    // the commanded pose while engaged; the drawer sliders are while off.

    const MEAS_D = { derivativeOn: "measurement" } as const;
    const pan = new PID2D({ x: MEAS_D, y: MEAS_D });
    const verge = new PID({
      limits: [0, distanceToVerge(VERGE_MIN_DISTANCE_MM, s.state.baseline)],
      ...MEAS_D,
    });
    const v_shift = new PID({
      limits: [-VSHIFT_LIMIT, VSHIFT_LIMIT],
      ...MEAS_D,
    });
    const vergenceControllers: VergenceControllers = { pan, verge, v_shift };
    let vergenceEngaged = false;

    /** The DOF the pose chain reads. Engaged: the loop's integrators (the
     *  sliders mirror them at the write-back throttle). Off: the sliders, with
     *  no `pan` — a disengage folds the correction into the target ray, so the
     *  two branches agree across the transition. */
    function heldDof(): VergenceSeed {
      return vergenceEngaged
        ? { pan: pan.value, verge: verge.value, v_shift: v_shift.value }
        : {
            pan: { x: 0, y: 0 },
            verge: s.state.verge,
            v_shift: radians(s.state.shift),
          };
    }

    // --- targeting ---------------------------------------------------------

    /** Per-eye trims from `steerEye`, in each eye's own angles. */
    const eyeTrim = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };

    /** Per-eye angles for a scan offset (zero offset = the aimed center). */
    function anglesAt(offset: Point2d, includeEyeTrim = true): { l: Point2d; r: Point2d } {
      const h = heldDof();
      const angles = scanAngles(
        { x: targetAngle.x + h.pan.x, y: targetAngle.y + h.pan.y },
        offset,
        s.state.baseline,
        vergeToDistance(h.verge, s.state.baseline),
        h.v_shift,
      );
      if (!includeEyeTrim) return angles;
      return {
        l: { x: angles.l.x + eyeTrim.L.x, y: angles.l.y + eyeTrim.L.y },
        r: { x: angles.r.x + eyeTrim.R.x, y: angles.r.y + eyeTrim.R.y },
      };
    }

    /** Display volts of a pose (the PosPads); the planner works in angles. */
    function voltsFor(angles: { l: Point2d; r: Point2d }): { l: Pos; r: Pos } {
      if (!triple) return { l: { x: 0, y: 0 }, r: { x: 0, y: 0 } };
      return { l: triple.conv.A2V.L(angles.l), r: triple.conv.A2V.R(angles.r) };
    }

    const centerAngles = (): { l: Point2d; r: Point2d } => anglesAt({ x: 0, y: 0 });
    const centerVolts = () => voltsFor(centerAngles());
    const eyeCenter = (side: Eye): Point2d => centerAngles()[side === "L" ? "l" : "r"];

    /** The scan's center ray in the wide angular frame, `A0 + pan`. */
    function scanCenterAngle(): Point2d {
      const p = heldDof().pan;
      return { x: targetAngle.x + p.x, y: targetAngle.y + p.y };
    }

    const scanMode = (): ScanMode =>
      isScanMode(s.state.scan_mode) ? s.state.scan_mode : "ellipse";

    let amplitudeMax: number = SCAN_AMP_RANGE.max;
    let scanMaxRates: Record<Eye, number | null> | null = null;

    function patternParams(): { axis: number; amp: number; ratio: number } {
      const amp = Number.isFinite(s.state.scan_amp) ? s.state.scan_amp : 0;
      const ratio = Number.isFinite(s.state.scan_ratio) ? s.state.scan_ratio : 1;
      return {
        axis: normalizeAxisDeg(s.state.scan_axis_deg),
        amp: Math.min(Math.max(amp, SCAN_AMP_RANGE.min), amplitudeMax),
        ratio: Math.min(Math.max(ratio, SCAN_RATIO_RANGE.min), SCAN_RATIO_RANGE.max),
      };
    }

    /** Wide-px projection of an eye's angle; {0,0} uncalibrated. */
    function projectPx(side: Eye, angle: Point2d): Point2d {
      if (!triple?.undistort) return { x: 0, y: 0 };
      return triple.conv.A2P.C(angle, false);
    }

    // --- motion (spec §actuation) ------------------------------------------
    // One motion lease on both eyes from activation to teardown. Idle aims
    // with `follow`; a scan replaces it per eye. Angles need the triple's
    // steering calibration in the motion thread, so nothing is sent before
    // it lands, and the pose is re-sent when the bound controller changes.

    let motion: MotionSession | null = null;
    const calibrated = () => motion?.calibrated ?? false;

    /** The DOF of the last pose the mirrors took. */
    let flown: VergenceSeed | null = null;
    /** The mirrors took the newest vergence step. */
    let stepTaken = true;

    /** A drag past the range reports once; the mirrors stay on the last
     *  accepted pose until a target is accepted again. Only a steering action
     *  ends a halt, so nothing is sent during one. False when refused. */
    function aim(): boolean {
      if (!motion || !triple || scanActive || motion.halted) return true;
      const h = heldDof();
      let taken: boolean;
      const trimmed = EYES.some(side => eyeTrim[side].x !== 0 || eyeTrim[side].y !== 0);
      if (!trimmed && Math.abs(h.v_shift) < DOF_EPS)
        taken = motion.follow("both", { angles: scanCenterAngle(), ...fixation(vergeToDistance(h.verge, s.state.baseline)) });
      else {
        const A = centerAngles();
        taken = motion.follow("both", { angles: [A.l, A.r] });
      }
      if (taken) flown = h;
      else if (vergenceEngaged && flown) {
        pan.value = flown.pan;
        verge.value = flown.verge;
        v_shift.value = flown.v_shift;
      }
      return taken;
    }

    // --- scan geometry (spec §views) ----------------------------------------

    function profileOf(side: Eye): ScanProfile {
      return normalizeScanProfile(s.state.scan_profiles[side], scanProfileFromState(s.state));
    }

    function planFor(side: Eye): EyeScanPlan {
      return eyeScanPlan(profileOf(side));
    }

    /** The scan the planner drew for the eye while running, else the plan on its nominal timing. */
    function drawnScan(side: Eye, plan: EyeScanPlan): { scan: AppliedScan; applied: boolean } {
      const eye = run?.eyes[side];
      if (eye && JSON.stringify(eye.plan.profile) === JSON.stringify(plan.profile)) return { scan: eye.applied, applied: true };
      return { scan: nominalScan(plan), applied: false };
    }

    /** The running path's offsets where they differ from the ones asked for; null otherwise. */
    function flownOffsetsOf(side: Eye): Point2d[] | null {
      const applied = run?.eyes[side].applied;
      return applied && (applied.timing.reach < 1 || refusals[side]) ? flownPath(applied, SCAN_PATH_SAMPLES) : null;
    }

    /** Focal length of each fovea at neutral aim, in its frame's pixels. */
    const foveaFocalPx: Record<Eye, number | null> = { L: null, R: null };

    const refusals: Record<Eye, ScanRefusal | null> = { L: null, R: null };
    function setRefusal(side: Eye, refusal: ScanRefusal | null): void {
      if (JSON.stringify(refusals[side]) === JSON.stringify(refusal)) return;
      refusals[side] = refusal;
      s.telemetry({ scan_refused: { ...refusals } });
    }

    /** Republishes the drawn geometry on every input that moves or reshapes
     *  the pattern; while scanning, the same inputs schedule the throttled
     *  replan. */
    function publishScanGeometry(): void {
      if (reconcileScanProfiles()) saveScan();
      profileAmplitudes = { L: s.state.scan_profiles.L.scan_amp, R: s.state.scan_profiles.R.scan_amp };
      drawSoon();
      if (!triple) return;
      aim();
      scheduleReplace();
    }

    let drawTimer: ReturnType<typeof setTimeout> | null = null;
    let lastDrawAt = -Infinity;
    /** Draws now, or when the last drawing is `DRAW_INTERVAL_MS` old. */
    function drawSoon(): void {
      if (drawTimer) return;
      const wait = lastDrawAt + DRAW_INTERVAL_MS - now();
      if (wait <= 0) return drawScanGeometry();
      drawTimer = setTimeout(drawScanGeometry, wait);
    }

    function cancelDraw(): void {
      if (drawTimer) clearTimeout(drawTimer);
      drawTimer = null;
    }

    /** The drawable scan geometry: the path per eye in volts (PosPads) and,
     *  calibrated, in wide px with its exposed windows. */
    function drawScanGeometry(): void {
      cancelDraw();
      lastDrawAt = now();
      const t = triple;
      if (!t) {
        s.telemetry({
          scan_path: { L: [], R: [] },
          scan_path_px: [],
          scan_path_closed: false,
          scan_zone: { L: null, R: null },
          scan_zone_px: null,
          scan_flown: { L: null, R: null },
          scan_flown_px: null,
          scan_window_px: [],
          scan_center_px: { x: 0, y: 0 },
          scan_scope: { L: null, R: null },
        });
        return;
      }
      pushNominalH();
      const plans = { L: planFor("L"), R: planFor("R") };
      const drawn = { L: drawnScan("L", plans.L), R: drawnScan("R", plans.R) };
      const paths: Record<Eye, Pos[]> = { L: [], R: [] };
      const zones: Record<Eye, Pos[] | null> = { L: null, R: null };
      const flown: Record<Eye, Pos[] | null> = { L: null, R: null };
      const flownOffsets = { L: flownOffsetsOf("L"), R: flownOffsetsOf("R") };
      for (const side of EYES) {
        const plan = plans[side];
        const path = planPath(plan, SCAN_PATH_SAMPLES);
        const toVolts = (o: Point2d): Pos => voltsFor(anglesAt(o))[side === "L" ? "l" : "r"];
        const projected = path.offsets.map(toVolts);
        flown[side] = flownOffsets[side]?.map(toVolts) ?? null;
        if (path.zone) zones[side] = projected;
        else paths[side] = projected;
      }
      const primary = plans.L;
      const primaryPath = planPath(primary, SCAN_PATH_SAMPLES);
      let pathPx: Point2d[] = [];
      let zonePx: Point2d[] | null = null;
      let flownPx: Point2d[] | null = null;
      let windowPx: Point2d[][] = [];
      let centerPx: Point2d = { x: 0, y: 0 };
      if (t.undistort) {
        const c = scanCenterAngle();
        const px = (o: Point2d): Point2d => t.conv.A2P.C({ x: c.x + o.x, y: c.y + o.y }, false);
        if (primaryPath.zone) zonePx = primaryPath.offsets.map(px);
        else pathPx = primaryPath.offsets.map(px);
        flownPx = flownOffsets.L?.map(px) ?? null;
        windowPx = scanWindowPaths(drawn.L.scan, SCAN_PATH_SAMPLES).map(seg => seg.map(px));
        centerPx = px({ x: 0, y: 0 });
      }
      s.telemetry({
        scan_path: paths,
        scan_path_px: pathPx,
        scan_path_closed: primaryPath.closed && !primaryPath.zone,
        scan_zone: zones,
        scan_zone_px: zonePx,
        scan_flown: flown,
        scan_flown_px: flownPx,
        scan_window_px: windowPx,
        scan_center_px: centerPx,
        scan_scope: {
          L: scanScope(drawn.L.scan, drawn.L.applied),
          R: scanScope(drawn.R.scan, drawn.R.applied),
        },
      });
    }

    function setTargetFromPixel(px: Point2d): void {
      eyeTrim.L = { x: 0, y: 0 };
      eyeTrim.R = { x: 0, y: 0 };
      target = px;
      targetAngle = triple?.undistort
        ? triple.undistort.angular([px], false)[0]
        : { x: 0, y: 0 };
      // Every target write feeds the capture-epoch ring (spec §control-law).
      recordTarget(targetRing, { t: Number(hostNowNs()), target }, TARGET_RING_CAP);
      // A steer re-references the loop: the new ray is the new intent.
      pan.value = { x: 0, y: 0 };
      steerStrip();
      s.telemetry({ target, target_angle: targetAngle });
      publishScanGeometry();
    }

    // --- scan lifecycle (spec §lifecycle) ----------------------------------
    // Session-local intent: never persisted, never auto-resumed on re-entry.
    // Each eye streams its own program against one phase reference; its
    // exposures are queued at fixed offsets from the eye's phase anchor.

    let scanActive = false;
    /** Invalidates a queued drag-release engagement when intent changes. */
    let targetingEpoch = 0;
    let startsPending = 0;
    /** False from teardown until the next activate. */
    let scanAllowed = false;
    /** `stopScan` commands whose stop op has not run yet. */
    let stopsPending = 0;
    /** Ends the wait for the planner's turns. */
    let stopWaiting: (() => void) | null = null;

    /** FIFO over camera timing and the scan: a fast toggle must not
     *  interleave an apply with an in-flight restore. */
    const queueScanOp = createTriggerOpChain((e) => console.error("[mirror-link] scan op failed:", e));

    let scanBlocked: StatusView | null = null;
    function publishScanBlocked(status: MotionStatus | null): void {
      scanBlocked = status && statusView(status);
      s.telemetry({ scan_blocked: scanBlocked });
    }

    /** Local mirror of the published `scan` readout (capture metadata reads it). */
    let activeScan: ScanTelemetry | null = null;

    // -- exposure records -----------------------------------------------------
    const exposures = { ok: 0, late: 0, missed: 0, other: 0 };
    let latenessUs = 0;
    let stalled = false;
    let warnedNoOk = false;
    /** When the last edit was applied in full. */
    let settledNs = 0n;
    let readStreamFaults = (): StreamFaults => ({});
    let warnedMismatch = false;
    const lastOkNs: Partial<Record<Eye, bigint>> = {};
    /** The run's first record per eye: an exposure was due by then. */
    const firstRecordNs: Partial<Record<Eye, bigint>> = {};
    const lastRecord: Partial<Record<Eye, object>> = {};

    function resetRunStats(): void {
      exposures.ok = exposures.late = exposures.missed = exposures.other = 0;
      latenessUs = 0;
      stalled = false;
      warnedNoOk = warnedMismatch = false;
      delete lastOkNs.L; delete lastOkNs.R;
      delete firstRecordNs.L; delete firstRecordNs.R;
      delete lastRecord.L; delete lastRecord.R;
    }

    function motionPerf(): MotionTelemetry {
      return {
        running: scanActive && run !== null,
        exposures: { ...exposures },
        lateness_us: latenessUs,
        stalled: scanActive && stalled,
      };
    }

    function publishPerf(): void {
      s.telemetry({ perf: { motion: motionPerf() } });
    }

    function onExposure(record: ExposureRecord): void {
      const side = record.cameras.find((c): c is Eye => c === "L" || c === "R");
      if (!run || !side || record.origin !== "request") return;
      lastRecord[side] = {
        id: record.id, request_id: record.requestId, occurrence: record.occurrence, status: record.status,
        trigger_ns: record.triggerNs?.toString() ?? null, planned_open_us: record.plannedOpenUs.toString(),
        pulse_us: record.pulseUs, calibration_id: record.calibrationId, profile: record.profile,
      };
      if (record.status === "Cancelled") return;
      firstRecordNs[side] ??= hostNowNs();
      const eye = run.eyes[side];
      const current = record.requestId !== null && eye.requests.includes(record.requestId);
      if (current && eye.replacing) {
        eye.replacing = false;
        endSettling();
      }
      if (record.status === "Ok") {
        exposures.ok++;
        lastOkNs[side] = hostNowNs();
        if (current) eye.lastOkTriggerNs = record.triggerNs ?? 0n;
        latenessUs = Number(record.triggerUs - record.plannedOpenUs);
        if (stalled) { stalled = false; publishPerf(); }
      } else if (record.status === "Late") exposures.late++;
      else if (record.status === "Timeout") exposures.missed++;
      else exposures.other++;
    }

    /** No OK exposure for {@link NO_OK_PERIODS} periods since the eye's last
     *  one, its first record or the last edit → `stalled` and one warning per run. */
    function watchNoOk(): void {
      if (!scanActive || !run || settlesPending > 0) return;
      const host = hostNowNs();
      const missing = EYES.filter(side => {
        const eye = run!.eyes[side];
        const seen = lastOkNs[side] ?? firstRecordNs[side];
        const since = seen !== undefined && seen < settledNs ? settledNs : seen;
        return since !== undefined && host - since > usToNs(NO_OK_PERIODS * eye.applied.periodUs) + EXPOSE_LEAD_NS;
      });
      stalled = missing.length > 0;
      if (stalled && !warnedNoOk) {
        warnedNoOk = true;
        const faults = readStreamFaults();
        const silent = missing.filter(side => !faults[side]);
        if (silent.length)
          report("mirror-link", `no fovea exposure confirmed for ${NO_OK_PERIODS} periods on ${silent.join(" and ")} — check trigger/strobe cabling`, "warning");
      }
    }

    // -- scan-specific preview and decoder pipes ----------------------------
    type ScanPipe = Brick & { pattern: string; unlink: () => void };
    const rasterPipes: Partial<Record<Eye, ScanPipe>> = {};
    const alternatingPipes: Partial<Record<Eye, ScanPipe>> = {};

    /** The brick, fed each of the eye's fired exposures; unlinked before it retires. */
    function linkedPipe(side: Eye, brick: Brick, pattern: string): ScanPipe {
      try {
        return Object.assign(brick, { pattern, unlink: motion!.lease.linkExposures(side, brick.pipeId) });
      } catch (e) {
        brick.retire();
        throw e;
      }
    }

    function retirePipe(pipe: ScanPipe): void {
      try {
        pipe.unlink();
      } finally {
        pipe.retire();
      }
    }
    let previewPipeRevision = 0;

    /** The source pipe's spec from the broker, else the shape it is advertised with. */
    function sourcePipeSpec(id: string, cam: CameraLease["camera"]): PipeSpec {
      try {
        const { handle, release } = leasePipe(broker, id);
        try {
          if (handle?.spec) return { ...handle.spec, id };
        } finally {
          release();
        }
      } catch {
        // not connectable from here — fall back to the advertised shape
      }
      return cameraPipeSpec(cam);
    }

    /** Move views and decoders off the scan pipes, then retire them. */
    function retireScanPipes(): void {
      for (const side of EYES) stopPhase(side);
      if (!EYES.some(side => alternatingPipes[side] || rasterPipes[side])) return;
      const failures: string[] = [];
      const step = (what: string, fn: () => void): void => {
        try { fn(); } catch (e) { failures.push(`${what}: ${errorLine(e)}`); }
      };
      step("views", () => s.setState("scanPipes", { L: null, R: null }));
      const hadRing = decoders.built;
      if (hadRing) step("ring reader", disposeRingNode);
      for (const side of EYES) {
        const raster = rasterPipes[side];
        delete rasterPipes[side];
        if (raster) step(`${side} raster retire`, () => retirePipe(raster));
        const alternating = alternatingPipes[side];
        delete alternatingPipes[side];
        if (alternating) step(`${side} alternating retire`, () => retirePipe(alternating));
      }
      if (hadRing && scanAllowed) step("ring reader", buildRingNode);
      if (failures.length)
        report("mirror-link", `scan pipe retire incomplete: ${failures.join("; ")}`, "warning");
    }

    /** Build, keep or rebuild each eye's scan pipe for its plan. */
    function syncScanPipes(): void {
      const t = triple;
      if (!t || !run) return;
      const changed: Eye[] = [];
      try {
        for (const side of EYES) {
          const { plan, applied } = run.eyes[side];
          const p = plan.profile;
          const wantAlternating = p.scan_mode === "sawtooth" && p.alternating;
          const previous = alternatingPipes[side];
          if (previous && (!wantAlternating || previous.pattern !== String(applied.periodUs))) {
            if (decoderNodes[side]?.pipeId === previous.pipeId) disposeDecoderEye(side);
            delete alternatingPipes[side];
            retirePipe(previous);
            changed.push(side);
          }
          if (wantAlternating && alternatingSeam && !alternatingPipes[side]) {
            if (decoderNodes[side]?.kind === "pixels") disposeDecoderEye(side);
            const camera = t.leases[side].camera;
            const source = foveaSource(t, side);
            const pipeId = `${nodeId.convert(camera.serial)}/alternating/${++previewPipeRevision}`;
            alternatingPipes[side] = linkedPipe(side, createAlternatingPipe(alternatingSeam, source,
              sourcePipeSpec(source, camera), pipeId, usToNs(applied.periodUs)), String(applied.periodUs));
            changed.push(side);
          }
          const wantRaster = p.scan_mode === "zigzag" && (applied.windows.length > 1 || p.zigzag_ambient);
          const pattern = JSON.stringify([applied.periodUs, applied.windows, p.zigzag_ambient]);
          const stack = rasterPipes[side];
          if (stack && (!wantRaster || stack.pattern !== pattern)) {
            delete rasterPipes[side];
            retirePipe(stack);
            changed.push(side);
          }
          if (wantRaster && rasterStackSeam && !rasterPipes[side]) {
            const camera = t.leases[side].camera;
            const source = foveaSource(t, side);
            const id = `${nodeId.convert(camera.serial)}/raster-stack/${++previewPipeRevision}`;
            const windows = applied.windows;
            const intervalsNs = windows.map((w, i) => {
              const gap = (windows[(i + 1) % windows.length]!.tOffsetUs - w.tOffsetUs) % applied.periodUs;
              return usToNs(gap > 0 ? gap : gap + applied.periodUs);
            });
            rasterPipes[side] = linkedPipe(side, createRasterStackPipe(rasterStackSeam, source, sourcePipeSpec(source, camera), id, {
              intervalsNs, pulseWidthsUs: windows.map(w => w.pulseUs), ambient: p.zigzag_ambient,
            }), pattern);
            changed.push(side);
          }
        }
      } catch (e) {
        retireScanPipes();
        throw e;
      }
      if (!changed.length) return;
      s.setState("scanPipes", {
        L: rasterPipes.L?.pipeId ?? alternatingPipes.L?.pipeId ?? null,
        R: rasterPipes.R?.pipeId ?? alternatingPipes.R?.pipeId ?? null,
      });
      if (scanAllowed && decoderEnabled()) {
        for (const side of new Set(changed)) {
          const node = decoderNodes[side];
          if (node && node.pipeId !== decoderSource(t, side, node.kind)) disposeDecoderEye(side);
        }
        buildRingNode();
      }
      for (const side of new Set(changed)) stopPhase(side);
      syncPhaseWorkers();
    }

    // -- camera programming (spec §exposure-windows) -------------------------
    /** The fovea cameras in trigger mode while a scan runs. */
    let cameras: TriggeredHold | null = null;
    const limitsOf = (side: Eye): TimingLimits => cameras?.limits(side) ?? UNKNOWN_LIMITS;

    /** Arms `side` for `pulseUs`; the armed camera's rate limit is the scan's. */
    async function armEye(side: Eye, t: CalibratedTriple, pulseUs: number): Promise<TriggeredTiming> {
      cameras ??= holdTriggeredCameras(t.leases);
      const timing = await cameras.arm(side, pulseUs);
      const max = limitsOf(side).frame_rate_max;
      scanMaxRates = { ...(scanMaxRates ?? { L: null, R: null }), [side]: Number.isFinite(max) ? max : null };
      s.telemetry({ scan_max_hz: scanMaxRates });
      return timing;
    }

    async function disarmCameras(): Promise<void> {
      const held = cameras;
      cameras = null;
      const failures = await held?.restore() ?? [];
      if (failures.length)
        report("mirror-link", `camera timing restore incomplete: ${failures.join("; ")}`, "warning");
    }

    // -- the run -------------------------------------------------------------
    type EyeRun = {
      plan: EyeScanPlan;
      /** The scan as the planner drew it: frame period, sweeps, windows. */
      applied: AppliedScan;
      center: Point2d;
      /** The phase reference, before the plan's phase and the optical lock. */
      referenceNs: bigint;
      anchorNs: bigint;
      /** Flown on the turns of an earlier path, until the edit settles. */
      keptTurns: boolean;
      timing: TriggeredTiming;
      /** The eye's repeating exposure requests, one per window. */
      requests: number[];
      /** First open of the current requests. */
      settledAtNs: bigint;
      /** The requests replaced others, whose exposures may arrive until theirs do. */
      replacing: boolean;
      /** Trigger time of the current requests' last good exposure. */
      lastOkTriggerNs: bigint;
      /** The accepted scan before the last replan, restored when the planner refuses the replan. */
      previous: Pick<EyeRun, "plan" | "applied" | "center" | "referenceNs" | "anchorNs" | "keptTurns"> | null;
      /** The edit the planner refused last, not sent again until it changes;
       *  one refused on kept turns still gets its own when it settles. */
      refused: { edit: string; keptTurns: boolean } | null;
      revision: number;
      startedAtNs: bigint;
    };
    let run: { id: number; eyes: Record<Eye, EyeRun> } | null = null;
    let runIds = 0;
    let revisions = 0;
    /** Labels each phase anchor's exposures for the scan pipes. */
    let exposurePrograms = 0;
    /** Optical-lock offset of each eye's phase anchor (ns). */
    const lockOffsetNs: Record<Eye, number> = { L: 0, R: 0 };

    function anchorFor(side: Eye, plan: EyeScanPlan, referenceNs: bigint): bigint {
      return referenceNs + BigInt(Math.round(plan.phaseUs * 1000 + lockOffsetNs[side]));
    }

    /** The readout each camera needs from a close to its next open, as the
     *  motion stream holds the eye's exposures to it. */
    function readoutUs(side: Eye): number {
      return readoutSpacingUs(limitsOf(side));
    }

    /** Stream `plan` on `side`: the planner's drawing of it, or the refusal
     *  of a path leaving the mirror's range, which leaves the running program
     *  untouched. */
    async function playEye(side: Eye, plan: EyeScanPlan, center: Point2d, phase: ScanPhase, accepted: ScanProfile | null, keepTurns = false):
        Promise<{ applied: AppliedScan; anchorNs: bigint; refusal: null } | { applied: null; refusal: ScanRefusal }> {
      motion!.lease.setReadout({ L: readoutUs("L"), R: readoutUs("R") });
      try {
        const drawn = await motion!.lease.scan(side, scanProgram(plan, center, keepTurns), phase);
        const timing = side === "L" ? drawn.left : drawn.right;
        if (!timing) throw new Error(`the planner drew no ${side} scan`);
        return { applied: appliedScan(plan, timing, readoutUs(side)), anchorNs: drawn.phaseAnchorNs, refusal: null };
      } catch (e) {
        const error = e as { code?: unknown; message?: unknown };
        if (typeof error.code !== "string") throw e;
        if (error.code === "Superseded") throw new MotionStatusError({ kind: "cancelled" });
        return { applied: null, refusal: { ...refusalFor(error.code, plan.profile, accepted), detail: String(error.message ?? "") } };
      }
    }

    /** Finds the turns of these eyes' scans off this thread, both at once,
     *  until a stop or `signal`: `playEye` then answers at once. */
    async function findTurns(
      eyes: { side: Eye; plan: EyeScanPlan; center: Point2d }[],
      { keepTurns = false, signal }: { keepTurns?: boolean; signal?: AbortSignal } = {},
    ): Promise<void> {
      if (!eyes.length) return;
      const stopped = new Promise<void>(resolve => {
        stopWaiting = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      const slow = setTimeout(() => s.telemetry({ scan_preparing: true }), PREPARING_AFTER_MS);
      try {
        await Promise.race([stopped,
          Promise.all(eyes.map(({ side, plan, center }) => motion!.lease.prepareScan(side, scanProgram(plan, center, keepTurns))))]);
      } finally {
        stopWaiting = null;
        clearTimeout(slow);
        s.telemetry({ scan_preparing: false });
      }
    }

    const editOf = (plan: EyeScanPlan, center: Point2d) => JSON.stringify([plan.profile, center]);
    const isRefused = ({ refused }: EyeRun, plan: EyeScanPlan, center: Point2d, editing: boolean) =>
      refused !== null && refused.edit === editOf(plan, center) && (editing || !refused.keptTurns);

    /** A stream without programs ends the run. A replan refused after its
     *  shape was accepted leaves the lane on the previous scan, so its
     *  exposures and pipes go back to it. */
    function onFault(fault: LeaseFault): void {
      if (endsPrograms(fault)) {
        stopWaiting?.();
        const kind = fault.source === "actuation" && fault.kind === "halted" ? "halted" : "stopped";
        void queueScanOp(() => abortScanNow(fault.detail, kind));
        return;
      }
      if (fault.source !== "planner" || fault.kind !== "plan" || !run) return;
      const side = fault.lane;
      if (side !== "L" && side !== "R") return;
      const eye = run.eyes[side];
      const previous = eye.previous;
      if (!previous) return;
      eye.previous = null;
      const { plan, center, keptTurns } = eye;
      void queueScanOp(async () => {
        if (!run || run.eyes[side] !== eye) return;
        if (eye.plan !== plan) {
          // A newer replan flies already; refused too, it falls back to the same scan.
          if (eye.previous) eye.previous = previous;
          return;
        }
        setRefusal(side, refusalFor(fault.detail, plan.profile, previous.plan.profile));
        Object.assign(eye, previous, { revision: ++revisions, refused: { edit: editOf(plan, center), keptTurns } });
        exposeEye(side, eye);
        setSettling(true);
        syncScanPipes();
        publishReadouts();
        publishScanGeometry();
      });
    }

    /** Replace the eye's exposures: one repeating trigger per window at its
     *  offset from the phase anchor, from the next slot that can still be met,
     *  labelled with its window (`slot`) and this anchor (`program`). They
     *  start once the eye is on the scan path, then fire through every later
     *  edit; new ones take over from the ones they replace. */
    function exposeEye(side: Eye, eye: EyeRun): void {
      const replaced = eye.requests;
      const fromNs = hostNowNs() + (replaced.length ? 0n : EXPOSE_LEAD_NS);
      const { windows, periodUs } = eye.applied;
      const periodNs = usToNs(periodUs);
      const program = ++exposurePrograms;
      const opens = windows.map(w => nextSlotNs(eye.anchorNs + usToNs(w.tOffsetUs), periodNs, fromNs));
      eye.requests = windows.map((w, slot) =>
        motion!.lease.expose({
        cameras: [side], pulseUs: w.pulseUs, atNs: opens[slot]!, everyUs: periodUs, throughTransfers: true, replaces: replaced, slot, program,
      }));
      eye.settledAtNs = opens.reduce((a, b) => (b < a ? b : a));
      eye.replacing = replaced.length > 0;
      eye.lastOkTriggerNs = 0n;
    }

    function cancelEye(eye: EyeRun): void {
      for (const id of eye.requests) motion?.lease.cancelExposure(id);
      eye.requests = [];
    }

    /** A scan faster than the camera never starts; a Snake, whose rows are
     *  its data, and a Ring that cannot expose one orbit never start either.
     *  Any other reason runs with a warning. */
    function validateTiming(side: Eye, scan: AppliedScan, timing: TriggeredTiming): void {
      const mode = scan.plan.mode;
      const refused = exposureFeasibility(scan.windows, scan.periodUs, timing, limitsOf(side))
        .find(r => r.kind === "cameraRate" || mode === "zigzag" || mode === "ellipse" && r.kind === "exposure");
      if (refused) throw new MotionStatusError({ ...refused, eye: side });
    }

    async function startScanNow(signal?: AbortSignal): Promise<boolean> {
      if (scanActive) return true;
      const t = triple;
      if (!scanAllowed || !t || !motion) {
        publishScanBlocked({ kind: "noCameras" });
        return false;
      }
      if (!motionNode().bound?.connected) {
        publishScanBlocked({ kind: "noController" });
        return false;
      }
      if (!motion.steerable()) return false;
      if (!calibrated()) {
        publishScanBlocked({ kind: "uncalibrated", detail: "mirror" });
        return false;
      }
      const plans = { L: planFor("L"), R: planFor("R") };
      const cancelled = () => !scanAllowed || triple !== t || stopsPending > 0 || !!signal?.aborted;
      // A Stop or a cancel sent during the synchronous register writes is
      // received only once the event loop turns.
      const leaveIfCancelled = async () => {
        await yieldTurn();
        if (cancelled()) throw new MotionStatusError({ kind: "cancelled" });
      };
      resetRunStats();
      let streamed = false;
      try {
        await findTurns(EYES.map(side => ({ side, plan: plans[side], center: eyeCenter(side) })), { signal });
        await leaveIfCancelled();
        const referenceNs = hostNowNs() + START_LEAD_NS;
        const drawn = {} as Record<Eye, { applied: AppliedScan; center: Point2d; anchorNs: bigint }>;
        for (const side of EYES) {
          const plan = plans[side];
          const center = eyeCenter(side);
          const anchorNs = anchorFor(side, plan, referenceNs);
          const played = await playEye(side, plan, center, { phaseAnchorNs: anchorNs }, null);
          setRefusal(side, played.refusal);
          if (played.refusal) throw new MotionStatusError({ kind: "refused", eye: side, fault: played.refusal.fault, detail: played.refusal.detail });
          streamed = true;
          drawn[side] = { applied: played.applied, center, anchorNs };
        }
        const timings = {} as Record<Eye, TriggeredTiming>;
        for (const side of EYES) {
          timings[side] = await armEye(side, t, drawn[side].applied.windows[0]!.pulseUs).catch(e => {
            throw new MotionStatusError({ kind: "exposure", eye: side, detail: errorLine(e) });
          });
          await leaveIfCancelled();
        }
        // The armed cameras' readouts space the windows.
        motion.lease.setReadout({ L: readoutUs("L"), R: readoutUs("R") });
        for (const side of EYES) {
          drawn[side].applied = appliedScan(plans[side], drawn[side].applied.timing, readoutUs(side));
          validateTiming(side, drawn[side].applied, timings[side]);
        }
        const eyes = {} as Record<Eye, EyeRun>;
        for (const side of EYES) {
          eyes[side] = {
            plan: plans[side], ...drawn[side], referenceNs, keptTurns: false, timing: timings[side], previous: null,
            requests: [], settledAtNs: 0n, replacing: false, lastOkTriggerNs: 0n, refused: null, revision: ++revisions, startedAtNs: referenceNs,
          };
          exposeEye(side, eyes[side]);
        }
        run = { id: ++runIds, eyes };
        scanActive = true;
        syncScanPipes();
        for (const side of EYES) {
          await applyEyeGain(side, plans[side].mode);
          await leaveIfCancelled();
        }
        publishScanBlocked(null);
        publishReadouts();
        publishScanGeometry();
        pushRingEnabled();
        publishPerf();
        // An edit made while the start was preparing.
        scheduleReplace();
        return true;
      } catch (e) {
        const current = run;
        run = null;
        scanActive = false;
        cancelReplace();
        try {
          if (current) for (const side of EYES) cancelEye(current.eyes[side]);
          if (streamed) aim();
          retireScanPipes();
        } finally {
          await disarmCameras();
          activeScan = null;
          s.telemetry({ scan: null, scan_eyes: { L: null, R: null } });
          await applyProfileGainNow("preview");
          if (!cancelled()) publishScanBlocked(statusOf(e));
        }
        return false;
      }
    }

    /** A new period carries on from the phase the scan is at, or joins the
     *  other eye's when that already runs at it. */
    function phaseOf(side: Eye, plan: EyeScanPlan, eyes: Record<Eye, EyeRun>): { referenceNs: bigint; carryPhase?: ScanPhase["carryPhase"] } {
      const eye = eyes[side], other = eyes[side === "L" ? "R" : "L"];
      if (plan.periodUs === eye.plan.periodUs) return { referenceNs: eye.referenceNs };
      if (plan.periodUs === other.plan.periodUs) return { referenceNs: other.referenceNs };
      return { referenceNs: eye.referenceNs, carryPhase: { fromUs: eye.plan.periodUs, toUs: plan.periodUs } };
    }

    const pathOf = (plan: EyeScanPlan, center: Point2d) => JSON.stringify([plan.shape, plan.fastest, center]);

    /** Replan the eyes whose program changed, re-expose the eyes whose
     *  windows changed by more than a controller tick; the scan never stops.
     *  While an edit goes on the eyes fly the turns last found, exposed as
     *  before; once it settles they take their own. */
    async function updateScanNow(editing = true): Promise<void> {
      const t = triple;
      if (!scanActive || !run || !t || !motion) return;
      const current = run;
      const next = EYES.map((side) => {
        const plan = planFor(side);
        const center = eyeCenter(side);
        const eye = current.eyes[side];
        const samePath = pathOf(plan, center) === pathOf(eye.plan, eye.center) && (editing || !eye.keptTurns);
        return { side, eye, plan, center, samePath };
      });
      await findTurns(next.filter(n => !n.samePath && !isRefused(n.eye, n.plan, n.center, editing)), { keepTurns: editing });
      if (run !== current || stopsPending > 0) return;
      let changed = false;
      for (const { side, eye, plan: searched, center, samePath } of next) {
        // The rest of a newer edit flies with the path in hand; its own path
        // is the next replan's.
        const newest = planFor(side);
        const plan = pathOf(newest, eyeCenter(side)) === pathOf(searched, center) ? newest : searched;
        if (isRefused(eye, plan, center, editing)) continue;
        eye.refused = null;
        let { referenceNs, carryPhase } = phaseOf(side, plan, current.eyes);
        let anchorNs = anchorFor(side, plan, referenceNs);
        const sameProgram = samePath && !carryPhase && anchorNs === eye.anchorNs;
        let applied = eye.applied;
        if (sameProgram) {
          if (refusals[side]) {
            setRefusal(side, null);
            drawScanGeometry();
          }
          if (same(plan.profile, eye.plan.profile)) continue;
          applied = appliedScan(plan, eye.applied.timing, readoutUs(side));
        } else {
          // The lock may take a refused step back while this plays: the next replan's.
          const offsetNs = anchorFor(side, plan, 0n);
          const played = await playEye(side, plan, center, { phaseAnchorNs: anchorNs, carryPhase }, eye.plan.profile, editing);
          setRefusal(side, played.refusal);
          if (played.refusal) {
            drawScanGeometry();
            continue;
          }
          applied = played.applied;
          anchorNs = played.anchorNs;
          referenceNs = anchorNs - offsetNs;
          eye.previous = {
            plan: eye.plan, applied: eye.applied, center: eye.center,
            referenceNs: eye.referenceNs, anchorNs: eye.anchorNs, keptTurns: eye.keptTurns,
          };
        }
        applied = editing && sameTiming(plan, eye.plan) ? { ...applied, windows: eye.applied.windows } : keepWindows(eye.applied, applied);
        const rewindowed = applied.windows !== eye.applied.windows || anchorNs !== eye.anchorNs;
        let timing = eye.timing;
        const { pulseUs } = applied.windows[0]!;
        if (pulseUs !== eye.applied.windows[0]!.pulseUs) {
          try {
            // A TriggerWidth camera exposes for the pulse: only a Timed one is armed for it.
            if (timing.exposure_mode === "Timed") {
              timing = await armEye(side, t, pulseUs);
              motion!.lease.setReadout({ L: readoutUs("L"), R: readoutUs("R") });
              applied = appliedScan(plan, applied.timing, readoutUs(side));
            }
            validateTiming(side, applied, timing);
          } catch (e) {
            return abortScanNow(`${side} scan update failed: ${errorLine(e)}`);
          }
          if (run !== current) return;
        }
        Object.assign(eye, {
          plan, applied, center, referenceNs, anchorNs, timing, revision: ++revisions,
          keptTurns: sameProgram ? eye.keptTurns : editing && !!plan.fastest,
        });
        if (rewindowed) exposeEye(side, eye);
        changed = true;
      }
      if (!changed) return;
      try {
        syncScanPipes();
      } catch (e) {
        return abortScanNow(`scan pipe rebuild failed: ${errorLine(e)}`);
      }
      await applyProfileGainNow();
      publishReadouts();
      drawSoon();
    }

    async function stopScanNow(): Promise<void> {
      const current = run;
      run = null;
      scanActive = false;
      cancelReplace();
      const t = triple;
      try {
        for (const side of EYES) if (current) cancelEye(current.eyes[side]);
        aim();
        retireScanPipes();
        if (t) await disarmCameras();
      } finally {
        activeScan = null;
        lockOffsetNs.L = lockOffsetNs.R = 0;
        splitReadouts = { L: null, R: null };
        s.telemetry({ scan: null, scan_eyes: splitReadouts });
        for (const [what, fn] of [["ring enable", pushRingEnabled], ["ring readout reset", resetRingTelemetry]] as const)
          try { fn(); } catch (e) { report("mirror-link", `scan stop: ${what} failed: ${errorLine(e)}`, "warning"); }
        try {
          await applyProfileGainNow("preview");
        } finally {
          publishPerf();
          publishScanGeometry();
        }
      }
    }

    async function abortScanNow(reason: string, kind: "stopped" | "halted" = "stopped"): Promise<void> {
      if (!scanActive) return;
      await stopScanNow();
      publishScanBlocked({ kind, detail: reason });
      report("mirror-link", reason, "warning");
    }

    /** Watch for missing exposures. */
    function tickScan(): void {
      if (!run) return;
      watchNoOk();
    }

    let splitReadouts: { L: ScanTelemetry | null; R: ScanTelemetry | null } = { L: null, R: null };

    function publishReadouts(): void {
      if (!run) return;
      const current = run;
      const readout = (side: Eye): ScanTelemetry => {
        const { plan, applied, timing } = current.eyes[side];
        const p = plan.profile;
        const reasons = exposureFeasibility(applied.windows, applied.periodUs, timing, limitsOf(side))
          .map(r => r.detail);
        return {
          mode: plan.mode, hz: plan.hz,
          amp_deg: p.scan_mode === "zigzag" ? p.zigzag_amp_x : p.scan_amp,
          period_us: applied.periodUs,
          ...(p.scan_mode === "zigzag" ? { zigzag: zigzagMetadata(p) } : {}),
          windows: applied.windows.map(w => ({ t_offset_us: w.tOffsetUs, pulse_us: w.pulseUs })),
          valid_fraction: applied.validFraction,
          fastest: applied.timing.fastest,
          residual: scanResidual({
            reach: applied.timing.reach, span: exposedSpan(applied), focalPx: foveaFocalPx[side],
            // The planner gives no spread for a repeating scan.
            departures: [{ rad: applied.timing.residualRad, d: applied.timing.residualD }],
          }),
          exposure_mode: timing.exposure_mode,
          exposure_us: { L: side === "L" ? timing.exposure_us : 0, R: side === "R" ? timing.exposure_us : 0 },
          frame_rate: { L: side === "L" ? timing.frame_rate : 0, R: side === "R" ? timing.frame_rate : 0 },
          mismatch: reasons.length > 0, mismatch_reason: reasons.length ? reasons.join("; ") : null,
        };
      };
      splitReadouts = { L: readout("L"), R: readout("R") };
      activeScan = {
        ...splitReadouts.L!,
        exposure_us: { L: splitReadouts.L!.exposure_us.L, R: splitReadouts.R!.exposure_us.R },
        frame_rate: { L: splitReadouts.L!.frame_rate.L, R: splitReadouts.R!.frame_rate.R },
        mismatch: !!(splitReadouts.L?.mismatch || splitReadouts.R?.mismatch),
        mismatch_reason: [splitReadouts.L?.mismatch_reason, splitReadouts.R?.mismatch_reason].filter((x, i, a) => x && a.indexOf(x) === i).join("; ") || null,
      };
      s.telemetry({ scan: activeScan, scan_eyes: splitReadouts });
      pushRingEnabled();
      if (activeScan.mismatch && !warnedMismatch) {
        warnedMismatch = true;
        report("mirror-link", `the cameras cannot take the exposure windows as asked: ${activeScan.mismatch_reason}`, "warning");
      }
      if (!activeScan.mismatch) warnedMismatch = false;
    }

    // -- snake optical lock (spec §optical-lock) -------------------------------
    // The lock moves only the eye's phase anchor: the mirror path and its
    // exposures shift together. A sample counts once every exposure taken at
    // the previous offset has drained.

    const phaseWorkers: Partial<Record<Eye, { revision: number; dispose(): void }>> = {};
    const phaseFeedback: typeof mirrorLink.telemetry.snake_feedback = { L: null, R: null };

    function stopPhase(side: Eye): void {
      const worker = phaseWorkers[side];
      delete phaseWorkers[side];
      worker?.dispose();
      if (phaseFeedback[side]) {
        phaseFeedback[side] = null;
        s.telemetry({ snake_feedback: { ...phaseFeedback } });
      }
    }

    function syncPhaseWorkers(): void {
      for (const side of EYES) {
        const eye = run?.eyes[side];
        if (!triple || !eye || !s.state.snake_lock[side] || eye.plan.mode !== "zigzag") {
          stopPhase(side);
          continue;
        }
        if (phaseWorkers[side]) continue;
        const params = phaseSamplingPlan(eye.plan.profile);
        const loop = new OpticalLock(eye.plan.profile.zigzag_row_duration_us);
        const publish = (status: string, cost: number | null = null) => {
          phaseFeedback[side] = { status, cost, offsetUs: lockOffsetNs[side] / 1000, driftUs: loop.driftNs / 1000 };
          s.telemetry({ snake_feedback: { ...phaseFeedback } });
        };
        if (!params) { publish("Check timing"); continue; }
        const source = params.stacked ? rasterPipes[side]?.pipeId : nodeId.convert(triple.leases[side].camera.serial);
        if (!source) { publish("Unavailable"); continue; }
        let attached: PipeLease | undefined;
        try {
          const pipeLease = leasePipe(broker, source);
          attached = pipeLease;
          const pipe = visionPipeInput(side, pipeLease.handle);
          let gateNs = eye.settledAtNs + usToNs(2 * eye.applied.periodUs);
          const handle = {
            revision: eye.revision,
            dispose() {
              try { worker.terminate(); } finally { pipeLease.release(); }
            },
          };
          const current = () => phaseWorkers[side] === handle && run?.eyes[side] === eye;
          const worker = createVisionWorker({ pipes: [pipe], params, meterName: "snake-phase/" + side }, result => {
            // A step replays the program flown: an edit on its way would be undone.
            if (!current() || settlesPending > 0 || hostNowNs() < gateNs) return;
            const cost = typeof result.values.cost === "number" ? result.values.cost : null;
            const delta = loop.observe(cost);
            if (delta) {
              lockOffsetNs[side] += delta;
              const anchorNs = anchorFor(side, eye.plan, eye.referenceNs);
              gateNs = BigInt(Number.MAX_SAFE_INTEGER) * 1000n;
              void playEye(side, eye.plan, eye.center, { phaseAnchorNs: anchorNs }, eye.plan.profile).then((played) => {
                if (!current()) return;
                if (played.refusal) {
                  lockOffsetNs[side] -= delta;
                  stopPhase(side);
                  publish("Refused");
                  return;
                }
                eye.anchorNs = anchorNs;
                exposeEye(side, eye);
                gateNs = eye.settledAtNs + usToNs(2 * eye.applied.periodUs);
                publish(loop.state, cost);
              }, (e) => {
                lockOffsetNs[side] -= delta;
                stopPhase(side);
                publish("Refused");
                report("mirror-link", side + " phase replan: " + errorLine(e), "warning");
              });
              return;
            }
            publish(loop.state, cost);
          });
          phaseWorkers[side] = handle;
          publish("Searching");
        } catch (e) {
          if (phaseWorkers[side]) stopPhase(side);
          else attached?.release();
          publish("Unavailable");
          report("mirror-link", side + " phase detector: " + errorLine(e), "warning");
        }
      }
    }

    // Coalesce live geometry changes at 30 Hz; latest wins.
    let replaceTimer: ReturnType<typeof setTimeout> | null = null;
    let replaceQueued = false;
    let lastReplaceAt = -Infinity;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let settling = false;
    /** Settles waiting for their timer or their turn on the chain. */
    let settlesPending = 0;

    function setSettling(value: boolean): void {
      if (settling === value) return;
      settling = value;
      s.telemetry({ scan_settling: value });
    }

    /** Settled once no settle is pending and no replaced exposure can still arrive. */
    function endSettling(): void {
      if (settlesPending === 0 && !EYES.some(side => run?.eyes[side].replacing)) setSettling(false);
    }

    /** Whether an eye flies something other than its profile and center ask for. */
    const edited = () => !!run && EYES.some((side) => {
      const eye = run!.eyes[side], plan = planFor(side);
      return !same(plan.profile, eye.plan.profile) || pathOf(plan, eyeCenter(side)) !== pathOf(eye.plan, eye.center);
    });

    function scheduleReplace(): void {
      if (!scanActive) return;
      // Reverting a refused edit asks for what already flies: the settle clears the refusal.
      if (edited() || EYES.some(side => refusals[side])) setSettling(true);
      if (settleTimer) clearTimeout(settleTimer);
      else settlesPending++;
      settleTimer = setTimeout(() => {
        settleTimer = null;
        void queueScanOp(async () => {
          try { await updateScanNow(false); }
          finally {
            settlesPending--;
            settledNs = hostNowNs();
            endSettling();
          }
        });
      }, SETTLE_MS);
      if (replaceTimer || replaceQueued) return;
      const wait = Math.max(0, lastReplaceAt + REPLACE_INTERVAL_MS - now());
      replaceTimer = setTimeout(() => {
        replaceTimer = null;
        replaceQueued = true;
        lastReplaceAt = now();
        void queueScanOp(async () => {
          replaceQueued = false;
          await updateScanNow();
        });
      }, wait);
    }

    function cancelReplace(): void {
      for (const timer of [replaceTimer, settleTimer]) if (timer) clearTimeout(timer);
      if (settleTimer) settlesPending--;
      replaceTimer = settleTimer = null;
      replaceQueued = false;
      setSettling(false);
    }

    // --- gain profiles -----------------------------------------------------
    let gainAllowed = false;
    function safeGain<T>(readGain: () => T, fallback: T): T {
      try { return readGain(); } catch { return fallback; }
    }

    const gainSnapshots: Partial<Record<Eye, GainSnapshot>> = {};
    let gainRange = { min: 0, max: 0 };
    const eyeGainRanges = { L: { min: 0, max: 0 }, R: { min: 0, max: 0 } };
    const cameraIntrinsics: Record<Eye, unknown> = { L: null, R: null };
    let amplitudeManual = false;
    let firstActivation = true;
    let zigzagAmplitudeManual: ZigzagAmplitudeManual = {
      L: { zigzag_amp_x: false, zigzag_amp_y: false },
      R: { zigzag_amp_x: false, zigzag_amp_y: false },
    };
    let linkedZigzagDefaults = mirrorLink.telemetry.scan_zigzag_amp_default;
    let eyeZigzagDefaults = mirrorLink.telemetry.scan_zigzag_amp_default_eyes;

    function withZigzagDefaults(profiles: Record<Eye, ScanProfile>, linked: boolean): Record<Eye, ScanProfile> {
      const next = { L: { ...profiles.L }, R: { ...profiles.R } };
      for (const side of EYES) {
        const defaults = linked ? linkedZigzagDefaults : eyeZigzagDefaults[side];
        for (const [axis, key] of ZIGZAG_AMPLITUDE_KEYS.entries())
          if (!zigzagAmplitudeManual[side][key]) next[side][key] = defaults[axis];
      }
      return next;
    }

    const readZigzagAmplitudes = (profiles: Record<Eye, ScanProfile>) => ({
      L: { zigzag_amp_x: profiles.L.zigzag_amp_x, zigzag_amp_y: profiles.L.zigzag_amp_y },
      R: { zigzag_amp_x: profiles.R.zigzag_amp_x, zigzag_amp_y: profiles.R.zigzag_amp_y },
    });
    let profileZigzagAmplitudes = readZigzagAmplitudes(s.state.scan_profiles);
    const readZigzagTiming = (profiles: Record<Eye, ScanProfile>) => {
      const timing = (profile: ScanProfile) => ({
        zigzag_period_us: profile.zigzag_period_us,
        zigzag_row_duration_us: profile.zigzag_row_duration_us,
        zigzag_row_blank_us: profile.zigzag_row_blank_us,
        zigzag_flyback_blank_us: profile.zigzag_flyback_blank_us,
      });
      return { L: timing(profiles.L), R: timing(profiles.R) };
    };
    let previousZigzagTiming = readZigzagTiming(s.state.scan_profiles);

    function editSharedZigzagAmplitude(key: typeof ZIGZAG_AMPLITUDE_KEYS[number]): void {
      if (validGain(s.state[key]) && s.state[key] !== profileZigzagAmplitudes.L[key]) {
        zigzagAmplitudeManual.L[key] = true;
        if (s.state.scan_synced) zigzagAmplitudeManual.R[key] = true;
      }
      publishScanGeometry();
      saveScan();
    }

    let profileAmplitudes = { L: s.state.scan_profiles.L.scan_amp, R: s.state.scan_profiles.R.scan_amp };

    /** Sets a state key, telling its writer only when the value is not the one written. */
    function tell<K extends keyof typeof s.state>(key: K, value: (typeof s.state)[K]): void {
      if (!same(value, s.state[key])) s.setState(key, value);
    }

    function acceptScanProfiles(requested: Record<Eye, ScanProfile>): boolean {
      const rates = scanMaxRates;
      const limit = (side: Eye) => rates
        ? clampScanProfileHz(requested[side], scanMaxHz(rates, s.state.scan_synced, side))
        : requested[side];
      const L = limit("L"), R = limit("R");
      const profiles = L === requested.L && R === requested.R ? requested : { L, R };
      const previous = s.state.scan_profiles;
      profileZigzagAmplitudes = readZigzagAmplitudes(profiles);
      previousZigzagTiming = readZigzagTiming(profiles);
      tell("scan_profiles", profiles);
      for (const key of SCAN_PROFILE_KEYS) tell(key, L[key] as never);
      return !same(profiles, previous);
    }

    /** The operator's or an accessory's settings for both eyes. */
    function editScanProfiles(profiles: Record<Eye, ScanProfile>): void {
      for (const side of EYES) {
        for (const key of ZIGZAG_AMPLITUDE_KEYS) {
          if (validGain(profiles?.[side]?.[key]) && profiles[side][key] !== profileZigzagAmplitudes[side][key])
            zigzagAmplitudeManual[side][key] = true;
        }
      }
      if (s.state.scan_synced) zigzagAmplitudeManual.R = { ...zigzagAmplitudeManual.L };
      if (EYES.some(side => profiles?.[side]?.scan_amp !== profileAmplitudes[side])) amplitudeManual = true;
      const fallback = scanProfileFromState(s.state);
      const normalized = {
        L: normalizeScanProfile(profiles?.L, { ...fallback, ...previousZigzagTiming.L }),
        R: normalizeScanProfile(profiles?.R, { ...fallback, ...previousZigzagTiming.R }),
      };
      for (const side of EYES)
        if (!isScanMode(normalized[side].scan_mode)) normalized[side].scan_mode = "ellipse";
      if (s.state.scan_synced) normalized.R = scanProfileFromState(normalized.L);
      acceptScanProfiles(normalized);
      saveScan();
      publishScanGeometry();
    }

    function reconcileScanProfiles(): boolean {
      const profiles = s.state.scan_profiles;
      const left = normalizeScanProfile(s.state, profiles.L);
      if (JSON.stringify(left) === JSON.stringify(profiles.L)) return acceptScanProfiles(profiles);
      return acceptScanProfiles(s.state.scan_synced ? splitScanProfiles(left) : { ...profiles, L: left });
    }

    function syncScanProfiles(linked: boolean, source: Eye): void {
      if (linked) {
        zigzagAmplitudeManual = { L: { ...zigzagAmplitudeManual[source] }, R: { ...zigzagAmplitudeManual[source] } };
        const profile = normalizeScanProfile(s.state.scan_profiles[source], scanProfileFromState(s.state));
        acceptScanProfiles(withZigzagDefaults(splitScanProfiles(profile), true));
      } else acceptScanProfiles(withZigzagDefaults(s.state.scan_profiles, false));
      saveScan();
      publishScanGeometry();
    }

    function setScanLinked(linked: boolean, source: Eye): void {
      if (linked === s.state.scan_synced) return;
      s.setState("scan_synced", linked);
      syncScanProfiles(linked, source);
    }

    const preferences = persistKeys(
      { read, update },
      MIRROR_LINK_PREFERENCES,
      {
        ...stateKeys(s, {
          scan_synced: readBool,
          auto_vergence_timeout_s: (stored) => clampAutoVergenceTimeout(stored),
          checker_capture: readCheckerCapture,
          display_synced: readBool,
        }),
        scan_profiles: {
          get: () => s.state.scan_profiles,
          set: (profiles: Record<Eye, ScanProfile>) => {
            profileZigzagAmplitudes = readZigzagAmplitudes(profiles);
            previousZigzagTiming = readZigzagTiming(profiles);
            tell("scan_profiles", profiles);
            for (const key of SCAN_PROFILE_KEYS) tell(key, profiles.L[key] as never);
          },
          normalize: readScanProfiles,
        },
        display_profiles: {
          get: () => s.state.display_profiles,
          set: setDisplayProfiles,
          normalize: (stored, current) => readDisplayProfiles(stored, current, s.state.display_synced),
        },
        scan_amp_manual: {
          get: () => amplitudeManual,
          set: (manual: boolean) => { amplitudeManual = manual; },
          normalize: readBool,
        },
        zigzag_amp_manual: {
          get: () => structuredClone(zigzagAmplitudeManual),
          set: (manual: ZigzagAmplitudeManual) => { zigzagAmplitudeManual = manual; },
          normalize: readZigzagManual,
        },
        linear_algorithms: {
          get: () => ({
            L: s.state.decoder_eyes.L.algorithm ?? "adaptive",
            R: s.state.decoder_eyes.R.algorithm ?? "adaptive",
          }),
          set: (algorithms: Record<Eye, LinearDecoderAlgorithm>) => {
            const { L, R } = s.state.decoder_eyes;
            s.setState("decoder_eyes", { L: { ...L, algorithm: algorithms.L }, R: { ...R, algorithm: algorithms.R } });
          },
          normalize: readAlgorithms,
        },
      },
      (e) => report("mirror-link", `preferences could not be saved: ${errorLine(e)}`, "warning"),
    );
    const saveScan = () => preferences.save("scan_synced", "scan_profiles", "scan_amp_manual", "zigzag_amp_manual");
    const saveDisplay = () => preferences.save("display_synced", "display_profiles");

    type GainContext = "preview" | ScanMode;
    const gainContext = (): GainContext => scanActive ? run?.eyes.L.plan.mode ?? "preview" : "preview";
    const gainFor = (context: GainContext, side: Eye): number | null => {
      const profile = s.state.display_profiles[side];
      return context === "preview" ? profile.preview_gain : profile.scan_gains[context];
    };

    function setDisplayProfiles(profiles: Record<Eye, EyeDisplayProfile>): void {
      tell("display_profiles", profiles);
      const left = profiles.L;
      tell("preview_gain", left.preview_gain);
      tell("scan_gains", left.scan_gains);
      tell("output_invert", left.output_invert);
      tell("rectify", left.rectify);
    }

    function patchDisplay(side: Eye, patch: EyeDisplayPatch, linked = s.state.display_synced): void {
      const before = s.state.display_profiles;
      const profile = normalizeDisplayProfile(patch, before[side]);
      const profiles = linked ? { L: profile, R: structuredClone(profile) } : { ...before, [side]: profile };
      setDisplayProfiles(profiles);
      saveDisplay();
      const rectifyChanged = EYES.some(eye => before[eye].rectify !== profiles[eye].rectify);
      const gainsChanged = EYES.some(eye => before[eye].preview_gain !== profiles[eye].preview_gain ||
        Object.keys(before[eye].scan_gains).some(mode => before[eye].scan_gains[mode as ScanMode] !== profiles[eye].scan_gains[mode as ScanMode]));
      if (rectifyChanged) void queueScanOp(async () => {
        const failure = buildRectify();
        if (failure !== null) await abortScanNow(`scan pipe rebuild failed: ${errorLine(failure)}`);
      });
      if (!gainsChanged || gainQueued) return;
      gainQueued = true;
      void queueScanOp(async () => {
        gainQueued = false;
        await applyProfileGainNow();
      });
    }

    /** A queued gain write takes the newest gain when its turn comes. */
    let gainQueued = false;
    const writtenGains: Partial<Record<Eye, number>> = {};

    async function applyEyeGain(side: Eye, context: GainContext): Promise<void> {
      const lease = triple?.leases[side];
      const range = s.state.display_synced ? gainRange : eyeGainRanges[side];
      const value = gainFor(context, side);
      if (!lease || !gainAllowed || !validGain(value) || range.min === range.max) return;
      const want = Math.min(Math.max(value, range.min), range.max);
      if (want !== value) {
        const before = s.state.display_profiles;
        const bounded = normalizeDisplayProfile(context === "preview" ? { preview_gain: want }
          : { scan_gains: { [context]: want } }, before[side]);
        setDisplayProfiles(s.state.display_synced ? { L: bounded, R: structuredClone(bounded) } : { ...before, [side]: bounded });
        saveDisplay();
      }
      if (writtenGains[side] !== want) await lease.reconfigure(() => {
        if (!gainSnapshots[side]) gainSnapshots[side] = snapshotGain(lease.camera);
        recordCameraSettings(lease.camera.serial, gainSettings(gainSnapshots[side]!));
        applyGain(lease.camera, want);
        writtenGains[side] = want;
      });
      if (side === "L") tell("gain", want);
    }

    /** Runs on the timing queue so gain changes cannot interleave with
     * camera arming or with restoring the preview profile. */
    async function applyProfileGainNow(context: GainContext = gainContext()): Promise<void> {
      for (const side of EYES) {
        const applied = context === "preview" ? context : run?.eyes[side].plan.mode ?? context;
        try {
          await applyEyeGain(side, applied);
        } catch (e) {
          report("mirror-link", `${side} gain override failed: ${errorLine(e)}`, "warning");
        }
      }
    }

    /** Restore both eyes' pre-session gain, best-effort (the lease may be
     *  releasing). Runs AFTER the exposure restore. */
    async function restoreGainNow(): Promise<void> {
      const t = triple;
      for (const side of EYES) {
        const snap = gainSnapshots[side];
        delete writtenGains[side];
        if (!snap) continue;
        if (t)
          try {
            await t.leases[side].reconfigure(() => {
              restoreGain(t.leases[side].camera, snap);
              cameraSettingsRestored(t.leases[side].camera.serial, ["gain", "gain_auto"]);
            });
          } catch {
            // best-effort — the lease may already be releasing
          }
        delete gainSnapshots[side];
      }
    }

    // --- chip decoders (spec §reader) ----------------------------------------

    const checkerCollections = createCheckerCollections(progress =>
      s.telemetry({ checker_collecting: progress }));
    closeCheckerCollections = checkerCollections.close;
    const decoders = createDecoders({
      s, broker, checkerCollections,
      triple: () => triple,
      run: () => run,
      scanActive: () => scanActive,
      scanReadout: side => splitReadouts[side],
      alternating: side => alternatingPipes[side],
      isRectified: side => !!rectifyIds[side],
      source: decoderSource,
    });
    const {
      decoderNodes, checker, checkerContext, inspectionIds, inspections, psfFocus, ring,
      decoderKind, checkerActive, checkerSignature, linearDecoderAxes, decoderEnabled, pushRingEnabled,
      syncDecoderNode, resetRingTelemetry, disposeDecoderEye, buildRingNode, disposeRingNode,
    } = decoders;

    // --- rectification (spec §views) ----------------------------------------
    // One homography undistort pipe per eye, warped with the mirrors' NOMINAL
    // pose — the scan center, no scan offset — and re-pushed whenever that pose
    // moves. The brick's ParamRing holds the newest sample for every later
    // frame, so there is no feeder.

    const rectifyIds: Partial<Record<Eye, string>> = {};
    /** The H last pushed per eye — an input that leaves the center pose
     *  where it was (a pattern-shape edit) pushes nothing. */
    const pushedH: Partial<Record<Eye, Float64Array>> = {};
    /** Rectify pipes may be built: from the lease until teardown begins. */
    let rectifyAllowed = false;

    /** The fovea pipe the scan pipes and the ring reader chain on: the
     *  rectify pipe while it exists, else the raw convert pipe. */
    function decoderSource(t: CalibratedTriple, side: Eye, kind: DecoderKind): string {
      // The signed reader needs both exposures, including saturation. The original
      // algorithm still consumes the centered difference shared with the preview.
      return (kind === "pixels" && s.state.decoder_eyes[side].algorithm === "original"
        ? alternatingPipes[side]?.pipeId : undefined)
        ?? foveaSource(t, side);
    }

    function foveaSource(t: CalibratedTriple, side: Eye): string {
      return rectifyIds[side] ?? nodeId.convert(t.leases[side].camera.serial);
    }

    /** Push the nominal H — `A2H[side]` of the center pose, the matrices
     *  `center_pose` records — to each rectify pipe whose H moved; a no-op
     *  without them. */
    function pushNominalH(): void {
      const t = triple;
      if (!t || (!rectifyIds.L && !rectifyIds.R)) return;
      const a = centerAngles();
      const at = hostNowNs();
      for (const side of EYES) {
        const id = rectifyIds[side];
        if (!id) continue;
        const H = (side === "L"
          ? t.conv.A2H.L(a.l)
          : t.conv.A2H.R(a.r)) as unknown as Float64Array;
        const prev = pushedH[side];
        if (
          prev &&
          prev.length === H.length &&
          prev.every((v, i) => v === H[i])
        )
          continue;
        pushHomography(id, at, H);
        pushedH[side] = Float64Array.from(H);
      }
    }

    /** Take the fovea consumers (ring reader, scan pipes) off the fovea
     *  pipes, run `swap`, then — outside the teardown drain — re-attach them
     *  to whatever the fovea pipes now are. Returns the scan-pipe rebuild's
     *  failure (null when none). */
    function rebindFoveaConsumers(swap: () => void): unknown {
      const hadRing = decoders.built;
      const hadScanPipes = EYES.some(side => alternatingPipes[side] || rasterPipes[side]);
      if (hadRing) disposeRingNode();
      if (hadScanPipes) retireScanPipes();
      swap();
      let failure: unknown = null;
      if (hadScanPipes && triple && scanAllowed)
        try {
          syncScanPipes();
        } catch (e) {
          failure = e;
        }
      if (hadRing && scanAllowed) buildRingNode();
      return failure;
    }

    /** Advertise one rectify pipe per eye, push the nominal H, publish
     *  `rectifyPipes`, and move the consumers onto them. Idempotent; a no-op
     *  without a leased, calibrated triple or with `rectify` off. Returns the
     *  scan-pipe rebuild's failure (null when none). */
    function buildRectify(): unknown {
      const t = triple;
      if (!t?.undistort || !rectifyAllowed) return null;
      const enable = EYES.filter(side => s.state.display_profiles[side].rectify && !rectifyIds[side]);
      const disable = EYES.filter(side => !s.state.display_profiles[side].rectify && rectifyIds[side]);
      if (!enable.length && !disable.length) return null;
      const built: Partial<Record<Eye, string>> = {};
      try {
        for (const side of enable)
          built[side] = advertiseHomographyUndistortPipe(undistortSeam, t.leases[side].camera);
      } catch (e) {
        for (const side of enable) {
          if (built[side]) retireUndistortPipe(undistortSeam, built[side]!);
          delete built[side];
        }
        report("mirror-link", `rectification unavailable: ${errorLine(e)}`, "warning");
      }
      const retiring = disable.map(side => rectifyIds[side]!);
      if (!retiring.length && !Object.keys(built).length) return null;
      // The views fall back before retiring the previously advertised pipe.
      if (retiring.length) s.setState("rectifyPipes", {
        L: disable.includes("L") ? null : rectifyIds.L ?? null,
        R: disable.includes("R") ? null : rectifyIds.R ?? null,
      });
      return rebindFoveaConsumers(() => {
        for (const side of disable) {
          delete rectifyIds[side];
          delete pushedH[side];
        }
        for (const id of retiring) {
          try { retireUndistortPipe(undistortSeam, id); }
          catch (error) { report("mirror-link", `rectify pipe retire incomplete: ${errorLine(error)}`, "warning"); }
        }
        for (const side of enable) {
          rectifyIds[side] = built[side];
          delete pushedH[side];
        }
        pushNominalH();
        s.setState("rectifyPipes", { L: rectifyIds.L ?? null, R: rectifyIds.R ?? null });
      });
    }

    /** The reverse, consumers first: `rectifyPipes` → null (the views fall
     *  back), the ring reader and the scan pipes let go, the pipes retire,
     *  and — outside the teardown drain — the consumers re-attach to the raw
     *  pipes. Best-effort per pipe. Returns the scan-pipe rebuild's failure. */
    function retireRectify(): unknown {
      const ids = EYES.flatMap((side) => rectifyIds[side] ?? []);
      if (ids.length === 0) return null;
      delete rectifyIds.L;
      delete rectifyIds.R;
      s.setState("rectifyPipes", { L: null, R: null });
      const failures: string[] = [];
      const failure = rebindFoveaConsumers(() => {
        for (const id of ids)
          try {
            retireUndistortPipe(undistortSeam, id);
          } catch (e) {
            failures.push(`${id}: ${errorLine(e)}`);
          }
      });
      if (failures.length)
        report(
          "mirror-link",
          `rectify pipe retire incomplete: ${failures.join("; ")}`,
          "warning",
        );
      return failure;
    }

    // --- capture (spec §capture) --------------------------------------------
    // The offline ring analyzer's input: full-depth L/R fovea frames + the
    // undistorted center, with the scan/reader state alongside them.

    let captureHelper: CaptureHelper | null = null;
    function checkerCollectionSource(side: Eye): CheckerCollectionSource | null {
      const { armed, count } = s.state.checker_capture[side];
      if (!armed) return null;
      const t = triple;
      const node = decoderNodes[side];
      const context = checkerContext[side];
      const current = run;
      const eye = current?.eyes[side];
      if (!t || !scanAllowed || !checkerActive(side) || node?.kind !== "checker" || !context || !current || !eye)
        return null;
      const settingsSignature = () => JSON.stringify({
        scan: s.state.scan_profiles[side],
        display: s.state.display_profiles[side],
        pose: centerAngles(),
        target: targetAngle,
        trim: eyeTrim[side],
      });
      const settings = settingsSignature();
      const warp = pushedH[side];
      const calibrations = cameraIntrinsics[side];
      const timing = eye.timing;
      const revision = eye.revision;
      const nominalAngle = eye.center;
      const afterSeq = checker[side]?.source.seqExact;
      const requestedAtNs = hostNowNs().toString();
      const mode = eye.plan.mode;
      const metadata = {
        image: {
          source: "checker-decoder-input",
          preprocessing: {
            converted_from_sensor: true,
            rectified: !!rectifyIds[side],
            preview_inverted: s.state.display_profiles[side].output_invert,
            inversion_applied_to_samples: false,
          },
          pipe: node.pipeId,
          epoch: node.pipeEpoch,
          pixel_format: node.spec.pixelFormat,
          checker_intensity: "max(R, G, B)",
          serial: t.leases[side].camera.serial,
          sensor_pixel_format: t.leases[side].camera.pixel_format,
          actual_gain_db: safeGain(() => t.leases[side].camera.gain, null),
          requested_gain_db: gainFor(mode, side),
          gain_auto: safeGain(() => t.leases[side].camera.gain_auto, null),
          exposure: {
            mode: timing.exposure_mode,
            timed_duration_us: timing.exposure_mode === "Timed" ? timing.exposure_us : null,
            trigger_widths_us: timing.exposure_mode === "TriggerWidth" ? eye.applied.windows.map(w => w.pulseUs) : null,
            frame_rate_readback_hz: timing.frame_rate,
          },
        },
        calibration: {
          triple_config_path: t.configPath,
          rectification_homography: warp ? Array.from(warp) : null,
          nominal_raw_to_rectified: Array.from(t.conv.A2H[side](nominalAngle) as unknown as Float64Array),
          fovea_intrinsic: calibrations,
          wide_intrinsic: t.undistort?.calibration ?? null,
          measured_magnification: t.magnification[side],
        },
        scan: {
          ...eyeProgramMetadata(side),
          nominal_pose: { angle_rad: nominalAngle },
          optical_axis_hints: linearDecoderAxes(side, node.spec) ?? null,
          exact_trigger_join: false,
        },
        requested_at_host_ns: requestedAtNs,
        context_id: context.id,
      };
      let requested = afterSeq;
      // A decoder frame can gather the exposures of a whole period.
      const earliestNs = notBeforeNs()[side === "L" ? "left" : "right"] + usToNs(eye.applied.periodUs);
      return {
        side, count, afterSeq,
        unavailable: checker[side]?.ok ? undefined : "No detected checker cells at capture time",
        metadata: JSON.parse(JSON.stringify(metadata, captureJsonReplacer)),
        current: () => scanAllowed && triple === t && decoderNodes[side] === node &&
          checkerContext[side] === context && checkerSignature(side) === context.signature &&
          run === current && current.eyes[side].revision === revision && settingsSignature() === settings,
        sample: async () => {
          const readout = checker[side];
          const seq = readout?.source.seqExact;
          if (!readout?.ok || !seq || seq === requested) return null;
          if (BigInt(readout.source.deviceTimestampExact ?? 0) < earliestNs) return null;
          requested = seq;
          return node.worker.captureCheckerFrame(side, context.id, seq);
        },
      };
    }

    let centerPipe: {
      shmName: string;
      maxBytes: number;
      channels: number;
    } | null = null;

    /** One eye's running program: what the kernel plays, its phase anchor,
     *  its exposures and the last exposure record. */
    function eyeProgramMetadata(side: Eye): Record<string, Serializable> {
      const current = run;
      if (!current) return {};
      const eye = current.eyes[side];
      return {
        run_id: current.id,
        revision: eye.revision,
        profile: structuredClone(eye.plan.profile) as unknown as Serializable,
        shape: structuredClone(eye.plan.shape) as unknown as Serializable,
        center_angle_rad: { ...eye.center },
        fastest: structuredClone(eye.plan.fastest ?? null) as unknown as Serializable,
        planned_timing: structuredClone(eye.applied.timing) as unknown as Serializable,
        period_us: eye.applied.periodUs,
        windows: eye.applied.windows.map(w => ({ t_offset_us: w.tOffsetUs, pulse_us: w.pulseUs })),
        valid_fraction: eye.applied.validFraction,
        phase_reference_ns: current.eyes[side].referenceNs.toString(),
        phase_anchor_ns: eye.anchorNs.toString(),
        optical_lock_offset_ns: lockOffsetNs[side],
        optical_lock: phaseFeedback[side],
        timing: structuredClone(eye.timing) as unknown as Serializable,
        last_exposure: (lastRecord[side] ?? null) as Serializable,
      };
    }

    /** The scan + reader context an offline decode needs next to the pixels. */
    function mirrorLinkMeta(): Serializable {
      const lapsOf = (eye: 0 | 1) => motionNode().probe()?.lanes[eye].program.laps ?? null;
      const t = triple;
      const A = t ? centerAngles() : null;
      const V = t ? centerVolts() : null;
      const g = patternParams();
      return {
        scan: activeScan,
        scan_synced: s.state.scan_synced,
        scan_eyes: splitReadouts,
        scan_programs: run ? { L: eyeProgramMetadata("L"), R: eyeProgramMetadata("R") } : null,
        scan_provenance: {
          scope: "applied-at-capture", exact_frame_match: false, captured_at_ns: hostNowNs().toString(),
          laps: { setting: motionNode().laps, L: lapsOf(0), R: lapsOf(1) },
        },
        decoder_eyes: structuredClone(s.state.decoder_eyes),
        requested_scan_profiles: structuredClone(s.state.scan_profiles),
        requested_pattern: {
          mode: scanMode(),
          axis_deg: g.axis,
          amp_deg: scanMode() === "zigzag" ? s.state.zigzag_amp_x : g.amp,
          ratio: g.ratio,
          ...(scanMode() === "zigzag" ? { zigzag: zigzagMetadata(s.state) } : {}),
          phase_rad: s.state.scan_phase,
        },
        ring: { L: ring.L, R: ring.R },
        requested_aiming_context: { target_angle: { ...targetAngle }, held_dof: structuredClone(heldDof()),
          baseline_mm: s.state.baseline, eye_trim_rad: structuredClone(eyeTrim) },
        shift: s.state.shift,
        "shift.unit": "degree",
        verge: s.state.verge,
        baseline: s.state.baseline,
        "baseline.unit": "millimeter",
        target_angle: { x: targetAngle.x, y: targetAngle.y },
        "target_angle.unit": "radian",
        // The CENTER pose's homographies — for reference only; the saved
        // fovea frames are deliberately unwarped.
        center_pose:
          t && V && A
            ? {
                volt: { L: V.l, R: V.r },
                angle: { L: A.l, R: A.r },
                H_L: Array.from(t.conv.A2H.L(A.l) as unknown as Float64Array),
                H_R: Array.from(t.conv.A2H.R(A.r) as unknown as Float64Array),
              }
            : null,
      } as Serializable;
    }

    function freezeInspection(side: Eye, request: DecoderInspectionRequest): DecoderInspection {
      const { frame, kind, previewInverted, cells, selectedCell, decoderSource, decoderReadout } = request;
      const [height, width] = frame.shape;
      if ((kind !== "pixels" && kind !== "checker") || frame.dtype !== "U8" ||
          frame.pixelFormat !== "RGBA8" || frame.channels !== 4 || frame.shape.length !== 2 ||
          !frame.shape.every(value => Number.isSafeInteger(value) && value > 0) ||
          !(frame.data instanceof ArrayBuffer) || frame.data.byteLength !== width * height * frame.channels)
        throw new Error("Decoder frame is unavailable");
      const frameMeta = frame.meta as {
        shm?: { seq?: string | bigint };
        frame?: { seq?: number; deviceTimestamp?: string; systemTimestamp?: string };
      } | undefined;
      const seqExact = frameMeta?.shm?.seq?.toString();
      const node = decoderNodes[side];
      const lease = triple?.leases[side];
      const eye = scanActive ? run?.eyes[side] : undefined;
      const scan = eye ? {
        state: structuredClone(eye.plan.profile),
        scope: scanScope(eye.applied, true),
        timed: eye.timing.exposure_mode === "Timed",
        exposure: structuredClone(eye.timing),
        program: eyeProgramMetadata(side),
        provenance: {
          scope: "applied-at-freeze" as const,
          exact_frame_match: false as const,
          captured_at_ns: hostNowNs().toString(),
          revision: eye.revision,
          run_id: run!.id,
        },
      } : null;
      // The app configuration is sampled when the user's displayed frame is
      // frozen. Decoder provenance is independent and travels on decoderSource.
      const { ring: _ring, ...settings } = mirrorLinkMeta() as Record<string, Serializable>;
      const metadata = JSON.parse(JSON.stringify({
        app: "mirror-link",
        side,
        displayed_frame: frame.meta,
        display_profile: s.state.display_profiles[side],
        decoder_pipe: node ? { id: node.pipeId, epoch: node.pipeEpoch } : null,
        calibration: {
          triple_config_path: triple?.configPath,
          fovea_intrinsic: cameraIntrinsics[side],
          rectification_homography: pushedH[side] && Array.from(pushedH[side]!),
        },
        camera: lease ? {
          serial: lease.camera.serial,
          sensor_pixel_format: lease.camera.pixel_format,
          actual_gain_db: safeGain(() => lease.camera.gain, null),
        } : null,
        settings,
      }, captureJsonReplacer));
      return {
        id: decoders.nextInspectionId(),
        kind, previewInverted, cells, decoderSource, decoderReadout,
        selectedCell: selectedCell && cells.some(cell =>
          cell.row === selectedCell.row && cell.column === selectedCell.column) ? selectedCell : null,
        source: {
          width, height,
          seq: seqExact === undefined ? frameMeta?.frame?.seq : Number(seqExact),
          seqExact,
          deviceTimestampExact: frameMeta?.frame?.deviceTimestamp,
          systemTimestampExact: frameMeta?.frame?.systemTimestamp,
        },
        channels: frame.channels,
        pixels: new Uint8Array(frame.data),
        scan,
        metadata,
      };
    }

    /** One capture shot. IDENTITY homographies and a full-frame rect: a frame
     *  that integrated a stretch of the path has no single pose to warp against,
     *  and the un-warped ring IS the thing being debugged (spec §capture). */
    /** Frames stamped from here on started exposing after now, on the eyes' current program.
     *  A frame is stamped when its exposure ends. */
    function notBeforeNs(): Record<"left" | "right" | "center", bigint> {
      const t = triple!, from = hostNowNs();
      const after = (startNs: bigint, exposureUs: number) => startNs + usToNs(exposureUs) + FRAME_STAMP_MARGIN_NS;
      const free = (camera: CameraLease["camera"]) => after(from, safeGain(() => camera.exposure, 0));
      const eye = (side: Eye) => {
        const flying = run?.eyes[side];
        if (!flying) return free(t.leases[side].camera);
        const { applied, timing, settledAtNs } = flying;
        const exposureUs = timing.exposure_mode === "TriggerWidth"
          ? Math.max(...applied.windows.map(w => w.pulseUs)) : timing.exposure_us;
        return after(settledAtNs > from ? settledAtNs : from, exposureUs);
      };
      return { left: eye("L"), right: eye("R"), center: free(t.leases.C.camera) };
    }

    function captureSnapshot(reset: boolean, indexed: boolean): CaptureShot {
      const shot = rawTripleShot({
        reset,
        indexed,
        stackCount: Math.max(1, s.state.cap_stack),
        note: "mirror-link: unwarped ring frames (a scanned frame has no single mirror pose)",
      });
      const { left, right, center } = notBeforeNs();
      const link = mirrorLinkMeta();
      const und = triple?.undistort;
      const wide =
        reset && und
          ? {
              sensor_size: und.sensor_size,
              focal: und.focal,
              center: und.center,
              fov: und.fov,
            }
          : {};
      const merge = (base: Serializable, extra: object): Serializable =>
        ({ ...(base as object), ...extra, mirror_link: link }) as Serializable;
      return {
        ...shot,
        notBeforeNs: { left, right, center },
        meta: {
          wide: reset ? merge(shot.meta.wide ?? {}, wide) : undefined,
          fovea: merge(shot.meta.fovea, {}),
          left: merge(shot.meta.left, {}),
          right: merge(shot.meta.right, {}),
        },
      };
    }

    // --- auto vergence (spec §targeting) ------------------------------------
    // The SAME fovea-into-wide template-match loop Disparity Scope runs (spec
    // disparity-scope §topology, §match-join, §control-law), with this app's
    // targeting: a target-centered strip sliced out of the C undistort and each
    // RAW fovea scaled to the same px-per-wide-px, matched per eye, joined at
    // ONE pid node that integrates {pan, verge, v_shift}. Its reconstruction IS
    // the scan CENTER — the pattern rides on top of it. Session-local intent,
    // like the scan: the nodes exist only while engaged.

    let stripSlice: SliceHandle | null = null;
    let stripScale: ScaleHandle | null = null;
    const needleScales: Partial<Record<Eye, ScaleHandle>> = {};
    let vergeNode: PidNodeHandle<EyeAngles> | null = null;
    let vergenceNode: { dispose(): void } | null = null;
    let vergenceStatus = "off";
    const NOT_FOLLOWING = "hold: mirrors not following";
    let vergenceOwner: "manual" | "automatic" | null = null;
    type AutomaticVergenceRun = {
      targetEpoch: number;
      expired: boolean;
      timer: ReturnType<typeof setTimeout> | null;
    };
    let automaticVergenceRun: AutomaticVergenceRun | null = null;

    function clearAutomaticVergenceDeadline(): void {
      if (
        automaticVergenceRun?.timer !== null &&
        automaticVergenceRun?.timer !== undefined
      )
        clearTimeout(automaticVergenceRun.timer);
      automaticVergenceRun = null;
    }

    /** Start the clock only after engagement succeeds. A new target gets a
     *  fresh budget; duplicate releases for the same target keep its deadline. */
    function armAutomaticVergenceDeadline(targetEpoch: number): void {
      if (
        vergenceOwner !== "automatic" ||
        automaticVergenceRun?.targetEpoch === targetEpoch
      )
        return;
      clearAutomaticVergenceDeadline();
      const run: AutomaticVergenceRun = {
        targetEpoch,
        expired: false,
        timer: null,
      };
      automaticVergenceRun = run;
      run.timer = setTimeout(
        () => {
          if (automaticVergenceRun !== run) return;
          run.timer = null;
          // Freeze control immediately even if a camera operation holds the FIFO.
          // Normal stop then flushes the held pose and retires workers/pipes.
          run.expired = true;
          void queueScanOp(async () => {
            if (automaticVergenceRun !== run || vergenceOwner !== "automatic")
              return;
            stopVergenceNow();
          });
        },
        clampAutoVergenceTimeout(s.state.auto_vergence_timeout_s) * 1000,
      );
    }

    /** Manual intent supersedes a deadline, including an already queued expiry. */
    function requestManualVergence(): void {
      targetingEpoch++;
      clearAutomaticVergenceDeadline();
      if (vergenceEngaged) vergenceOwner = "manual";
    }

    /** Wide/fovea source dims — the loop's crop space + needle base, read once
     *  per activation (spec disparity-scope §needle-geometry). */
    let wide: Size = { width: 0, height: 0 };
    let foveaDims: Size = { width: 0, height: 0 };
    let lastVergeStep = 0;
    let lastDofWrite = 0;
    /** A Verge/Shift slider is under the pointer — the write-back would yank a
     *  fully-controlled knob mid-drag (spec §targeting). */
    let dofHeld = false;
    /** Capture-epoch target ring (spec disparity-scope §capture-epoch-target). */
    const targetRing: TargetSample[] = [];

    const MATCH_IDS = matchNodeIds("mirror-link");

    function vergeLimit(): number {
      return distanceToVerge(VERGE_MIN_DISTANCE_MM, s.state.baseline);
    }

    const matchLoop = createMatchVergence({
      controllers: { pan, verge, v_shift },
      shiftLimitRad: SHIFT_LIMIT,
      geometry: () => ({ wide, fovea: foveaDims, magnification: triple?.magnification ?? null,
        zoomOverride: triple?.zoomOverride ?? null, knob: 0 }),
      tuning: () => s.state.tuning,
      now,
    });

    function publishVergenceStatus(): void {
      s.telemetry({ vergence_status: vergenceStatus });
    }

    /** Re-seed both DOF controllers from the sliders — the release half of
     *  `holdDof`, and the same assignment the per-DOF watches make. */
    function seedDofFromState(): void {
      if (!vergenceEngaged) return;
      verge.value = s.state.verge;
      v_shift.value = radians(s.state.shift);
      lastDofWrite = now(); // resume the mirror from THIS value, not the old one
    }

    /** Mirror the integrators into the drawer sliders (spec §targeting): while
     *  engaged the loop OWNS `verge`/`shift`, so the sliders show the result and
     *  HOLD it on disengage. Throttled — a per-step `setState` would flood the
     *  channel; the writes re-publish the drawn ring through their watches. */
    const DOF_WRITE_INTERVAL_MS = 100;
    function writeBackDof(force = false): void {
      if (!vergenceEngaged) return;
      if (dofHeld && !force) return; // a pointer owns the slider
      const t = now();
      if (!force && t - lastDofWrite < DOF_WRITE_INTERVAL_MS) return;
      lastDofWrite = t;
      stepTaken = aim(); // a refused pose returns the integrators before the sliders show them
      s.setState("verge", verge.value);
      s.setState("shift", deg(v_shift.value));
      publishScanGeometry(); // `pan` moves the pattern without touching state
    }

    function steerStrip(): void {
      if (wide.width) stripSlice?.steer(matchLoop.stripRect(target));
    }

    function retuneScalers(): void {
      if (!wide.width) return;
      const { ratio, dsize } = matchLoop.scales();
      stripScale?.retune({ ratio });
      needleScales.L?.retune({ dsize });
      needleScales.R?.retune({ dsize });
    }

    // --- the join + the control step (spec disparity-scope §match-join) ------

    function onMatch(side: Eye, r: VisionResult): void {
      if (
        !vergenceEngaged ||
        (vergenceOwner === "automatic" &&
          (automaticVergenceRun?.expired || startsPending > 0))
      )
        return;
      const v = r.values as unknown as TemplateMatchValues;
      vergeNode?.ingest(side === "L" ? "l" : "r");
      const { rect } = matchLoop.lift(v);
      // ABSOLUTE wide px, not strip-local: the wide view draws these directly.
      const abs = { rect: { ...rect, x: v.origin.x + rect.x, y: v.origin.y + rect.y }, score: v.score };
      s.telemetry(side === "L" ? { match_left: abs } : { match_right: abs });
      const joined = matchLoop.join(side, v);
      if (joined.kind === "stale") {
        vergenceStatus = "hold: match stale";
        publishVergenceStatus();
      }
      if (joined.kind !== "pair") return;
      runVergence({
        l: joined.l,
        r: joined.r,
        target: targetAtEpoch(targetRing, v.deviceTimestamp, target),
        scores: joined.scores,
        overridden: false, // no drag override in this app — steer re-seeds instead
      });
    }

    /** The control law, run inside the pid node's step. Returns the commanded
     *  center angles; on any hold the held pose, so the mirrors freeze. */
    function vergenceStep(projection: ScopeProjection): EyeAngles {
      const held = centerAngles();
      if (!triple || !triple.undistort) {
        vergenceStatus = "no calibration";
        return held;
      }
      if (scanActive) {
        // The needle is a RING, not the dot the match was cut from — a step now
        // would servo on noise. Hold; the integrators keep their values.
        vergenceStatus = "paused: scanning";
        return held;
      }
      const t = now();
      const dt = Math.min(
        (t - lastVergeStep) * s.state.tuning.sensitivity,
        DT_MAX_FRAMES,
      );
      const out = stepVergence(
        projection,
        vergenceControllers,
        { P2A: triple.conv.P2A, A2V: triple.conv.A2V },
        { baseline: s.state.baseline, minScore: s.state.tuning.min_score },
        dt,
      );
      if (!out) {
        vergenceStatus = "hold: match low score";
        return held;
      }
      lastVergeStep = t;
      vergenceStatus = stepTaken ? "tracking" : NOT_FOLLOWING;
      // The step moved the integrators and `heldDof` reads them, so the pose
      // chain IS the reconstruction — evaluated against the LIVE target (only
      // the PID ERROR uses the capture-epoch one; spec §capture-epoch-target).
      return centerAngles();
    }

    /** Steps only while the mirrors follow: a step they refuse is undone. */
    function runVergence(projection: ScopeProjection): void {
      if (!vergeNode) return;
      if (motion?.halted) vergenceStatus = NOT_FOLLOWING;
      else {
        outputOf(vergeNode.step(() => vergenceStep(projection)));
        writeBackDof(); // republishes the geometry → the idle pose + any restart
      }
      publishVergenceStatus();
    }

    /** Seed the integrators from the CURRENT commanded pose — ANGLES, never a
     *  volts round-trip (spec disparity-scope §seed-space). */
    function seedVergenceFromPose(): void {
      if (!triple || !triple.undistort) return;
      // The manual eye trims remain in anglesAt; do not seed them twice.
      const A = anglesAt({ x: 0, y: 0 }, false);
      const seed = seedVergence(
        A.l,
        A.r,
        targetAngle,
        s.state.baseline,
        SEED_PARALLEL_EPS,
      );
      pan.value = seed.pan;
      verge.value = seed.verge;
      v_shift.value = seed.v_shift;
    }

    /** Local mirror of the published refusal — the runtime hands no telemetry
     *  back, and the `startVergence` command reports the reason it just set. */
    let vergenceBlocked: StatusView | null = null;
    function publishVergenceBlocked(status: MotionStatus | null): void {
      vergenceBlocked = status && statusView(status);
      s.telemetry({ vergence_blocked: vergenceBlocked });
    }

    function startVergenceNow(
      owner: "manual" | "automatic" = "manual",
    ): boolean {
      const t = triple;
      if (vergenceEngaged) {
        if (owner === "manual") {
          clearAutomaticVergenceDeadline();
          vergenceOwner = "manual";
        }
        return true;
      }
      if (!t) {
        publishVergenceBlocked({ kind: "noCameras" });
        return false;
      }
      if (!t.undistort) {
        publishVergenceBlocked({ kind: "uncalibrated", detail: "wide undistort" });
        return false;
      }
      if (!wide.width) {
        publishVergenceBlocked({ kind: "noFrame", detail: "wide" });
        return false;
      }
      const serialC = t.leases.C.camera.serial;
      const cSourceId = s.state.undistortPipe ?? nodeId.convert(serialC);
      const leases: PipeLease[] = [];
      const connect = (role: string, pipeId: string): PipeInput => {
        const lease = leasePipe(broker, pipeId);
        leases.push(lease);
        return visionPipeInput(role, lease.handle);
      };

      const workers: Partial<Record<Eye, VisionWorkerHandle>> = {};
      let unregister = () => {};
      const node = {
        dispose() {
          // Stop reading BEFORE the consumer gate drops (FIFO teardown).
          for (const side of EYES) workers[side]?.terminate();
          matchLoop.reset();
          vergeNode?.dispose();
          vergeNode = null;
          unregister();
          for (const lease of leases) lease.release();
          for (const side of EYES) {
            needleScales[side]?.retire();
            delete needleScales[side];
          }
          stripScale?.retire();
          stripScale = null;
          stripSlice?.retire();
          stripSlice = null;
        },
      };
      vergenceNode = node;
      try {
        // Seed BEFORE engaging: `heldDof` still reads the sliders here, so the
        // reconstruction reproduces exactly the pose the mirrors hold.
        seedVergenceFromPose();

        const { ratio, dsize: dsize0 } = matchLoop.scales();
        stripSlice = createSlicePipe(
          sliceSeam,
          cSourceId,
          nodeId.slice(serialC, "vergence-strip"),
          { rect: matchLoop.stripRect(target), maxWidth: wide.width, maxHeight: wide.height },
        );
        stripScale = createStripScale(scaleSeam, stripSlice.pipeId, wide, ratio);
        for (const side of EYES)
          needleScales[side] = createNeedleScale(scaleSeam, t.leases[side].camera, "vergence-needle", dsize0);
        unregister = registerGraphWiring(matchWiring(MATCH_IDS, "win/mirror-link",
          { L: needleScales.L!.pipeId, R: needleScales.R!.pipeId }, stripScale.pipeId));
        for (const side of EYES)
          workers[side] = createVisionWorker(
            {
              pipes: [
                connect("needle", needleScales[side]!.pipeId),
                connect("haystack", stripScale.pipeId),
              ],
              // No debugger window in this app — the correlation heatmap is never
              // consumed, so it is never computed.
              params: { kind: "template-match", emitHeatmap: false },
              meterName: MATCH_IDS[side],
            },
            (r) => onMatch(side, r),
          );
        vergeNode = createPidNode<EyeAngles>({
          id: nodeId.win("mirror-link", "pid"),
          kind: "pid",
          owner: "win/mirror-link",
          inputs: [
            { from: MATCH_IDS.L, port: "l" },
            { from: MATCH_IDS.R, port: "r" },
          ],
          // Its output is the center pose the follow target (and, scanning,
          // each eye's program) is built around.
          outputs: [{ to: nodeId.controller(), port: "mirror-link" }],
          controllers: { pan, verge, v_shift },
        });
      } catch (e) {
        vergenceNode = null;
        node.dispose();
        throw e;
      }
      vergenceEngaged = true;
      flown = heldDof();
      stepTaken = true;
      vergenceOwner = owner;
      lastVergeStep = now();
      vergenceStatus = scanActive ? "paused: scanning" : "tracking";
      s.setState("auto_vergence", true);
      publishVergenceBlocked(null);
      publishVergenceStatus();
      return true;
    }

    function stopVergenceNow(): void {
      clearAutomaticVergenceDeadline();
      vergenceOwner = null;
      if (!vergenceEngaged && !vergenceNode) return;
      // FLUSH before disengaging: `heldDof` falls back to the sliders, which
      // must already carry the loop's values or the pose would jump. `pan` has
      // no slider — it folds into the target ray, which IS where the foveas are
      // now aimed (the same collective apply the old servo did).
      if (vergenceEngaged && triple?.undistort) {
        writeBackDof(true);
        targetAngle = {
          x: targetAngle.x + pan.value.x,
          y: targetAngle.y + pan.value.y,
        };
        target = triple.conv.A2P.C(targetAngle, false);
        recordTarget(
          targetRing,
          { t: Number(hostNowNs()), target },
          TARGET_RING_CAP,
        );
        s.telemetry({ target, target_angle: targetAngle });
        pan.value = { x: 0, y: 0 };
      }
      vergenceEngaged = false;
      const node = vergenceNode;
      vergenceNode = null;
      node?.dispose();
      vergenceStatus = "off";
      s.setState("auto_vergence", false);
      publishVergenceBlocked(null);
      publishVergenceStatus();
      s.telemetry({ match_left: null, match_right: null });
      publishScanGeometry();
    }

    // --- recording (spec §recording) ---------------------------------------

    const recording = createRawRecording({
      connectors: () => s.connectors,
      id: "recorder/mirror-link",
      broker,
      rawPipes,
      compress: compressSeam,
      streams: () =>
        triple
          ? {
              "left-fovea": triple.leases.L.camera,
              center: triple.leases.C.camera,
              "right-fovea": triple.leases.R.camera,
            }
          : null,
      finished: (foveaPath) =>
        process.parentPort?.postMessage({
          type: "recording:finished",
          path: foveaPath,
        }),
      telemetry: (patch) => s.telemetry(patch),
    });

    const nextConnectorCapture = connectorSaveDirectory("mirror-link");
    const connectorCommands = createConnectorCommands({
      config: () => structuredClone({ linked: s.state.scan_synced, L: s.state.scan_profiles.L, R: s.state.scan_profiles.R }),
      apply({ linked, L, R }) {
        setScanLinked(linked, "L");
        editScanProfiles({ L, R });
      },
      scanning: () => scanActive && !!run,
      settling: () => settling,
      refusal: () => EYES.flatMap(side => refusals[side] ? [`${side}: ${refusals[side].detail ?? refusals[side].fault}`] : []).join("; ") || null,
      revision: () => EYES.map(side => run?.eyes[side].revision).join("/"),
      exposedAtNs: side => run?.eyes[side].lastOkTriggerNs ?? 0n,
      timing: () => splitReadouts,
      async shoot(options) {
        if (!captureHelper) throw new Error("Capture not ready");
        return captureHelper.saveShot(await nextConnectorCapture(), options);
      },
    });

    async function activateSession(scope: ResourceScope): Promise<void> {
      if (firstActivation && s.state.scan_amp !== mirrorLink.state.scan_amp) amplitudeManual = true;
      firstActivation = false;
      await preferences.load();
      if (scope.cancelled) return;
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "pipes", label: "Building undistort pipes" },
        { id: "recording", label: "Preparing recording" },
        { id: "controller", label: "Wiring controller" },
      ]);

      monitor.start("lease");
      const t = await scope.use(() => acquireTriple(s, scope.signal), leased => {
        if (triple === leased) triple = null;
        releaseLeases(leased);
      }); // drains LAST
      if (!t) return; // frozen at "Leasing cameras" (contention/fail)
      triple = t;
      // Active intrinsic records describe their calibrated sensor frame; legacy
      // records lack ROI origin/binning, so do not mix in current ROI offsets.
      const intrinsic = await Promise.allSettled(
        EYES.map((side) => loadIntrinsic(t.leases[side].camera)),
      );
      if (scope.cancelled) return;
      reconcileScanProfiles();
      let defaultAmplitude = mirrorLink.state.scan_amp;
      let intrinsicAmplitudeMax = SCAN_AMP_RANGE.max as number;
      const fov = EYES.map((side, i) => {
        const result = intrinsic[i];
        cameraIntrinsics[side] = result.status === "fulfilled" ? result.value.undistort?.calibration ?? null : null;
        const direct = result.status === "fulfilled" ? result.value.undistort?.fov : undefined;
        // Reuse the calibrated virtual-camera focal at neutral aim where a
        // fovea has extrinsic geometry and no standalone intrinsic model.
        const measured = t.magnification[side];
        const zoom = t.zoomOverride != null && Number.isFinite(t.zoomOverride) && t.zoomOverride > 0
          ? t.zoomOverride : measured;
        let fallback = { x: NaN, y: NaN };
        if (t.undistort && zoom != null && Number.isFinite(zoom) && zoom > 0) {
          try {
            const camera = t.leases[side].camera;
            const size = { width: camera.getFeatureInt("Width"), height: camera.getFeatureInt("Height") };
            const model = deriveFoveaIntrinsics(t.undistort, { x: 0, y: 0 }, zoom, size);
            foveaFocalPx[side] = model.f.x;
            fallback = {
              x: verticalScanFov(model.f.x, size.width) ?? NaN,
              y: verticalScanFov(model.f.y, size.height) ?? NaN,
            };
          } catch { /* No virtual fovea intrinsics. */ }
        }
        const usable = (v: number | undefined): v is number =>
          typeof v === "number" && Number.isFinite(v) && v > 0 && v <= Math.PI;
        return {
          x: usable(direct?.x) ? direct.x : fallback.x,
          y: usable(direct?.y) ? direct.y : fallback.y,
        };
      });
      intrinsicAmplitudeMax = maximumScanAmplitude(fov[0].y, fov[1].y) ?? intrinsicAmplitudeMax;
      defaultAmplitude = defaultScanAmplitude(fov[0].y, fov[1].y) ?? defaultAmplitude;
      amplitudeMax = Math.max(
        SCAN_AMP_RANGE.max,
        intrinsicAmplitudeMax,
        defaultAmplitude,
        amplitudeManual ? s.state.scan_amp : 0,
        s.state.scan_profiles.L.scan_amp,
        s.state.scan_profiles.R.scan_amp,
      );
      if (!amplitudeManual) {
        s.setState("scan_amp", defaultAmplitude);
        s.setState("scan_profiles", {
          L: { ...s.state.scan_profiles.L, scan_amp: defaultAmplitude },
          R: { ...s.state.scan_profiles.R, scan_amp: defaultAmplitude },
        });
      }
      const angularDefaults = fov.map(({ x, y }) => [defaultZigzagAmplitude(x), defaultZigzagAmplitude(y)]);
      const fallback = [mirrorLink.state.zigzag_amp_x, mirrorLink.state.zigzag_amp_y] as const;
      const defaultForAxis = (axis: 0 | 1) => {
        const left = angularDefaults[0][axis];
        const right = angularDefaults[1][axis];
        return left === null || right === null ? left ?? right ?? fallback[axis] : Math.min(left, right);
      };
      linkedZigzagDefaults = [defaultForAxis(0), defaultForAxis(1)];
      eyeZigzagDefaults = {
        L: [angularDefaults[0][0] ?? linkedZigzagDefaults[0], angularDefaults[0][1] ?? linkedZigzagDefaults[1]],
        R: [angularDefaults[1][0] ?? linkedZigzagDefaults[0], angularDefaults[1][1] ?? linkedZigzagDefaults[1]],
      };
      const zigzagProfiles = withZigzagDefaults(s.state.scan_profiles, s.state.scan_synced);
      acceptScanProfiles(zigzagProfiles);
      s.telemetry({
        scan_amp_default: defaultAmplitude,
        scan_zigzag_amp_default: linkedZigzagDefaults,
        scan_zigzag_amp_default_eyes: eyeZigzagDefaults,
        scan_zigzag_amp_max: [
          Math.min(180, Math.max(2, maximumScanAmplitude(fov[0].x, fov[1].x) ?? 0, zigzagProfiles.L.zigzag_amp_x, zigzagProfiles.R.zigzag_amp_x)),
          Math.min(180, Math.max(2, intrinsicAmplitudeMax, zigzagProfiles.L.zigzag_amp_y, zigzagProfiles.R.zigzag_amp_y)),
        ],
        scan_amp_max: amplitudeMax,
      });
      gainAllowed = true;
      rectifyAllowed = true;
      scope.defer(() => {
        gainAllowed = false;
        rectifyAllowed = false;
      });
      monitor.done("lease");

      // Gain override (spec §gain): snapshot both eyes, publish the shared
      // range, then SEED `state.gain` from the live camera on a first entry
      // (no write) or re-apply a carried-over value.
      const ZERO_RANGE = { min: 0, max: 0 };
      // A camera with no gain surface records NO snapshot — restore then skips
      // it rather than writing a value we never read.
      for (const side of EYES) {
        const snap = safeGain(() => snapshotGain(t.leases[side].camera), null);
        if (snap) gainSnapshots[side] = snap;
      }
      scope.defer(() => queueScanOp(restoreGainNow));
      for (const side of EYES)
        eyeGainRanges[side] = safeGain(() => t.leases[side].camera.gain_range, ZERO_RANGE);
      gainRange = intersectRanges(eyeGainRanges.L, eyeGainRanges.R);
      s.telemetry({ gain_range: gainRange, eye_gain_ranges: { ...eyeGainRanges } });
      const seeds = {
        L: safeGain(() => t.leases.L.camera.gain, undefined),
        R: safeGain(() => t.leases.R.camera.gain, undefined),
      };
      const profiles = structuredClone(s.state.display_profiles);
      for (const side of EYES) {
        const seed = seeds[s.state.display_synced ? "L" : side];
        if (!validGain(seed)) continue;
        profiles[side].preview_gain ??= seed;
        for (const mode of SCAN_MODES)
          profiles[side].scan_gains[mode] ??= seed;
      }
      setDisplayProfiles(profiles);
      s.setState("gain", profiles.L.preview_gain);
      // A fresh profile using the current gain need not disable auto gain.
      if (EYES.some(side => validGain(profiles[side].preview_gain) && profiles[side].preview_gain !== seeds[side]))
        await queueScanOp(() => applyProfileGainNow("preview"));
      if (scope.cancelled) return;
      reconcileScanProfiles();
      preferences.save();

      // DISPLAY-ONLY: label the leased triple by role (L/C/R) in the profiler.
      scope.defer(
        registerGraphWiring({
          roles: {
            [t.leases.L.camera.serial]: "L",
            [t.leases.C.camera.serial]: "C",
            [t.leases.R.camera.serial]: "R",
          },
          nodes: [],
          edges: [],
        }),
      );

      monitor.start("pipes");
      const taps = new DisposerBag();
      publishSerials(t.leases, taps, s);
      readStreamFaults = watchStreamFaults("mirror-link", t.leases, taps, stream_faults => s.telemetry({ stream_faults }));
      scope.defer(() => taps.dispose());
      // The center intrinsic undistort pipe — the steering surface (spec
      // §views). The L/R views bind scan ?? rectify ?? raw convert: a frame
      // exposed along a stretch of the scan path has no single mirror pose, so
      // the rectification warps with the NOMINAL (scan center) pose.
      let undistortC: string | null = null;
      if (t.undistort) {
        undistortC = advertiseUndistortPipe(
          undistortSeam,
          t.leases.C.camera,
          t.undistort.calibration,
        );
        const pipeId = undistortC;
        s.setState("undistortPipe", pipeId);
        scope.defer(() => {
          retireUndistortPipe(undistortSeam, pipeId);
          s.setState("undistortPipe", null);
        });
      }
      // Rectify pipes (spec §views): built before any consumer exists, retired
      // after the ring reader let go (LIFO) and before the center undistort.
      buildRectify();
      scope.defer(() => void retireRectify());
      // Ring reader (spec §reader): OPTIONAL, default OFF. Built here only when
      // an eye's decoder is already on; the `decoder_eyes` watch builds/disposes
      // it live. ONE defer, in the same drain position: it stops reading +
      // releases its pipes before the undistort retire and the lease release.
      scope.defer(() => disposeRingNode());
      if (decoderEnabled()) buildRingNode();

      // The vergence loop's crop space (spec §targeting): the wide frame it
      // slices, and the fovea dims the needle scaler's base pairs with a
      // MEASURED magnification (spec disparity-scope §needle-geometry).
      wide = {
        width: t.leases.C.camera.getFeatureInt("Width"),
        height: t.leases.C.camera.getFeatureInt("Height"),
      };
      foveaDims = {
        width: t.leases.L.camera.getFeatureInt("Width"),
        height: t.leases.L.camera.getFeatureInt("Height"),
      };
      verge.setLimits([0, vergeLimit()]);
      matchLoop.syncGains(s.state.tuning);
      // OPTIONAL, default OFF — the same on-demand shape as the ring reader.
      if (s.state.auto_vergence) startVergenceNow();
      scope.defer(() => stopVergenceNow());
      monitor.done("pipes");

      // Capture node (spec §capture). The raw L/R producers are PRE-ACQUIRED
      // here, not per shot: `rawPipes.acquire` on a 0→1 transition advertises
      // the pipe (allocating a CAPTURE_RING_DEPTH × full-depth-frame SHM ring)
      // and runs the native attach, both SYNCHRONOUS on the orchestrator loop
      // that also carries the scan commands and exposure records — tens of ms
      // of stall per shot. Pre-acquired, the
      // shot path only bumps a refcount + opens the consumer gate. The
      // producers stay PARKED until that gate opens, so this costs nothing
      // while idle and touches no camera setting (attach subscribes to the
      // existing Arv::Stream).
      for (const side of EYES) {
        const camera = t.leases[side].camera;
        const pipeId = `camera/${camera.serial}/raw`;
        const held = rawPipes.acquire({
          kind: "raw",
          camera,
          pipeId,
          spec: rawPipeSpec(camera, pipeId, CAPTURE_RING_DEPTH),
        });
        scope.defer(() => held.release());
      }
      {
        const capCenterId =
          undistortC ?? nodeId.convert(t.leases.C.camera.serial);
        const { handle: capCenter, release } = leasePipe(broker, capCenterId);
        scope.defer(release);
        centerPipe = {
          shmName: capCenter.shmName,
          maxBytes: capCenter.spec.maxBytes ?? capCenter.spec.bytesPerFrame,
          channels: capCenter.spec.channels,
        };
        scope.defer(() => {
          centerPipe = null;
        });
        captureHelper = createCaptureHelper({
          connectors: () => s.connectors,
          id: nodeId.win("mirror-link", "capture"),
          broker,
          rawPipes,
          graphInputs: {
            left: `camera/${t.leases.L.camera.serial}/raw`,
            right: `camera/${t.leases.R.camera.serial}/raw`,
            center: capCenterId,
          },
          cameras: () =>
            triple
              ? { left: triple.leases.L.camera, right: triple.leases.R.camera }
              : null,
          centerPipe: () => centerPipe,
          snapshot: (reset, indexed) =>
            triple ? captureSnapshot(reset, indexed) : null,
          recordingActive: () => recording.active,
          png16: () => EYES.some(side => decoderKind(side) === "checker"),
          attachments: signal => checkerCollections.collect(EYES.flatMap(side => {
            const source = checkerCollectionSource(side);
            return source ? [source] : [];
          }), signal),
          telemetry: (patch) => s.telemetry(patch),
        });
        captureHelper.build();
      }

      monitor.start("recording");
      // Awaited drain: an in-flight recording finalizes BEFORE the pipes retire
      // + the leases release (LIFO — registered after the retirers above).
      scope.defer(async () => void (await recording.stop()));
      // An in-flight capture must finish (its raw pipes release) before the
      // recording drain and the lease release.
      scope.defer(async () => {
        const capture = captureHelper;
        captureHelper = null;
        try {
          await capture?.activeCapture;
        } finally {
          try { await capture?.stop(); }
          finally { await checkerCollections.cancelActive(); }
        }
      });
      monitor.done("recording");

      monitor.start("controller");
      motion = openMotionLease({
        owner: "mirror-link", from: nodeId.win("mirror-link", "pid"), triple: t,
        aim: () => {
          aim();
          if (scanActive) scheduleReplace();
        },
        halted: (on) => {
          if (on && !scanActive) publishScanBlocked({ kind: "halted" });
          else if (!on && scanBlocked?.kind === "halted") publishScanBlocked(null);
        },
      });
      const unsubscribeExposure = motion.lease.onExposure(onExposure);
      const unsubscribeFault = motion.lease.onFault(onFault);
      // --- teardown (LIFO — the LAST registered drains FIRST; spec §teardown)
      // (1) stop the scan while the leases are live, (2) release the
      // mirrors, (3) drop the triple — then the earlier registrations
      // (capture, recording, vergence, pipes, camera leases).
      scope.defer(() => {
        triple = null;
        s.telemetry({ ready: false });
      });
      scope.defer(async () => {
        clearInterval(ticker);
        unsubscribeExposure();
        unsubscribeFault();
        const held = motion;
        motion = null;
        await held?.release();
      });
      scope.defer(async () => {
        scanAllowed = false;
        stopWaiting?.();
        decoders.psfVisible = false;
        for (const side of EYES) {
          psfFocus[side] = null;
          delete inspections[side];
          inspectionIds[side] = null;
        }
        s.telemetry({ decoder_inspection: { ...inspectionIds } });
        clearAutomaticVergenceDeadline();
        gainAllowed = false;
        rectifyAllowed = false;
        await queueScanOp(async () => {
          try {
            stopVergenceNow();
          } catch (e) {
            report("mirror-link", `vergence stop failed on teardown: ${errorLine(e)}`, "warning");
          }
          try {
            await stopScanNow();
          } catch (e) {
            report("mirror-link", `scan stop failed on teardown: ${errorLine(e)}`, "warning");
          } finally {
            await restoreGainNow();
          }
        });
      });

      scanAllowed = true;
      // Telemetry tick: watches for missing exposures.
      const ticker = setInterval(() => {
        tickScan();
        const A = centerAngles();
        const V = voltsFor(A);
        s.telemetry({
          volt: { L: V.l, R: V.r },
          L_PX: projectPx("L", A.l),
          R_PX: projectPx("R", A.r),
          perf: { motion: motionPerf() },
        });
      }, VOLT_TELEMETRY_INTERVAL_MS);
      if (t.undistort) target = t.conv.A2P.C(targetAngle, false);
      s.telemetry({ target, target_angle: targetAngle });
      publishScanGeometry();

      monitor.done("controller");
      s.telemetry({ ready: true });
      monitor.complete();
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        // After the full drain (leases released, timing restored). Scan intent
        // is session-local — a re-entry starts idle.
        cancelDraw();
        preferences.flush();
        eyeTrim.L = { x: 0, y: 0 };
        eyeTrim.R = { x: 0, y: 0 };
        target = { x: 0, y: 0 };
        targetAngle = { x: 0, y: 0 };
        activeScan = null;
        resetRunStats();
        gainRange = { min: 0, max: 0 };
        scanMaxRates = null;
        ring.L = ring.R = null;
        s.resetTelemetry([
          "vergence_status",
          "vergence_blocked",
          "match_left",
          "match_right",
          "ring",
          "eye_gain_ranges",
          "scan",
          "scan_max_hz",
          "scan_preparing",
          "scan_settling",
          "scan_blocked",
          "scan_refused",
          "scan_path",
          "scan_path_px",
          "scan_path_closed",
          "scan_zone",
          "scan_zone_px",
          "scan_flown",
          "scan_flown_px",
          "scan_window_px",
          "scan_center_px",
          "perf",
          "gain_range",
          "L_PX",
          "R_PX",
        ]);
      },
      watch: {
        // Everything that moves or reshapes the commanded pattern republishes
        // the drawn geometry (never per tick — spec §views), which while
        // scanning also replans the changed eyes (spec §actuation). Verge and Shift
        // ARE the loop's DOF: while engaged a MANUAL write re-seeds that
        // controller (the write-back's own values compare equal and no-op).
        verge() {
          const byHand = !vergenceEngaged || Math.abs(s.state.verge - verge.value) > DOF_EPS;
          if (vergenceEngaged && byHand) verge.value = s.state.verge;
          publishScanGeometry();
          if (byHand) motion?.steerable();
        },
        shift() {
          const byHand = !vergenceEngaged || Math.abs(radians(s.state.shift) - v_shift.value) > DOF_EPS;
          if (vergenceEngaged && byHand) v_shift.value = radians(s.state.shift);
          publishScanGeometry();
          if (byHand) motion?.steerable();
        },
        baseline(mm) {
          if (typeof mm === "number") verge.setLimits([0, vergeLimit()]);
          publishScanGeometry();
        },
        tuning() {
          matchLoop.syncGains(s.state.tuning);
          retuneScalers();
          steerStrip();
        },
        auto_vergence(on) {
          requestManualVergence();
          void queueScanOp(async () => {
            if (on) startVergenceNow();
            else stopVergenceNow();
          });
        },
        auto_vergence_timeout_s(value) {
          const timeout = clampAutoVergenceTimeout(value);
          if (timeout !== value) s.setState("auto_vergence_timeout_s", timeout);
          preferences.save("auto_vergence_timeout_s");
        },
        // Pattern SHAPE (spec §scan-patterns): live while scanning — the drawn
        // geometry republishes and the changed lanes restart against the run's
        // reference phase (throttled). Out-of-range values are clamped and written back, so the
        // pane never shows a value the scan does not run (a server write fires
        // no watch — the republish below covers it).
        scan_amp(v) {
          amplitudeManual = true;
          const a = Number.isFinite(v)
            ? Math.min(Math.max(v, SCAN_AMP_RANGE.min), amplitudeMax)
            : SCAN_AMP_RANGE.min;
          if (a !== v) s.setState("scan_amp", a);
          saveScan();
          publishScanGeometry();
        },
        scan_ratio(v) {
          saveScan();
          const r = Number.isFinite(v)
            ? Math.min(Math.max(v, SCAN_RATIO_RANGE.min), SCAN_RATIO_RANGE.max)
            : SCAN_RATIO_RANGE.max;
          if (r !== v) s.setState("scan_ratio", r);
          publishScanGeometry();
        },
        scan_axis_deg(v) {
          saveScan();
          const d = normalizeAxisDeg(v);
          if (d !== v) s.setState("scan_axis_deg", d);
          publishScanGeometry();
        },
        saw_window(v) {
          saveScan();
          const w = windowFrom(v);
          if (!sameWindowValue(w, v)) s.setState("saw_window", w);
          publishScanGeometry();
        },
        scan_phase(v) {
          const p = normalizeScanPhase(v);
          if (p !== v) s.setState("scan_phase", p);
          saveScan();
          publishScanGeometry();
        },
        snake_lock() {
          void queueScanOp(async () => {
            for (const side of EYES) if (!s.state.snake_lock[side]) stopPhase(side);
            syncPhaseWorkers();
          });
        },
        scan_synced(synced) {
          syncScanProfiles(synced, "L");
        },
        alternating() { publishScanGeometry(); saveScan(); },
        zigzag_period_us(value) {
          const period = scanProfileFromState(s.state).zigzag_period_us;
          if (value !== period) s.setState("zigzag_period_us", period);
        },
        zigzag_row_duration_us() { publishScanGeometry(); saveScan(); },
        zigzag_row_blank_us() { publishScanGeometry(); saveScan(); },
        zigzag_flyback_blank_us() { publishScanGeometry(); saveScan(); },
        zigzag_batch_rows() { publishScanGeometry(); saveScan(); },
        zigzag_ambient() { publishScanGeometry(); saveScan(); },
        zigzag_rows() { publishScanGeometry(); saveScan(); },
        zigzag_amp_x() { editSharedZigzagAmplitude("zigzag_amp_x"); },
        zigzag_amp_y() { editSharedZigzagAmplitude("zigzag_amp_y"); },
        zigzag_row_phase() { publishScanGeometry(); saveScan(); },
        zigzag_phase() { publishScanGeometry(); saveScan(); },
        scan_profiles(profiles) {
          editScanProfiles(profiles);
        },
        scan_hz(v) {
          const hz = scanProfileFromState(s.state).scan_hz;
          if (hz !== v) s.setState("scan_hz", hz);
          publishScanGeometry();
          saveScan();
        },
        scan_mode(m) {
          if (!isScanMode(m)) s.setState("scan_mode", "ellipse");
          saveScan();
          publishScanGeometry();
        },
        // Gain rides the SAME FIFO chain as the exposure ops (spec §gain) — a
        // drag must never interleave with an apply/restore on the same lease.
        gain(dB) {
          if (!validGain(dB)) return;
          const mode = gainContext();
          patchDisplay("L", mode === "preview"
            ? { preview_gain: dB }
            : { scan_gains: { ...s.state.display_profiles.L.scan_gains, [mode]: dB } });
        },
        preview_gain(dB) { patchDisplay("L", { preview_gain: dB }); },
        scan_gains(gains) { patchDisplay("L", { scan_gains: gains }); },
        output_invert(value) { patchDisplay("L", { output_invert: value }); },
        // Strips are built only while a histogram stage is on screen.
        ring_view(view) {
          s.setState("decoder_eyes", {L:{...s.state.decoder_eyes.L,view},R:{...s.state.decoder_eyes.R,view}});
          pushRingEnabled();
        },
        decoder_eyes() {
          preferences.save("linear_algorithms");
          syncDecoderNode();
        },
        // Rectification (spec §views): on the scan ops' chain, since it moves
        // the scan pipes. Both directions idempotent, no-ops without a triple
        // (activation builds it from the state).
        rectify(value) { patchDisplay("L", { rectify: value }); },
      },
      commands: {
        async inspectDecoder({ requests }) {
          if (!scanAllowed) return {};
          const frozen = EYES.flatMap(side => {
            const request = requests[side];
            return request ? [[side, freezeInspection(side, request)] as const] : [];
          });
          if (!frozen.length) return {};
          const accessories = captureAccessories(s.connectors, "inspection");
          const result: Partial<Record<Eye, number>> = {};
          for (const [side, inspection] of frozen) {
            inspections[side] = { frame: inspection, accessories };
            result[side] = inspectionIds[side] = inspection.id;
          }
          s.telemetry({ decoder_inspection: { ...inspectionIds } });
          return result;
        },
        async getDecoderInspection({ side, id }) {
          if (!EYES.includes(side)) return null;
          const inspection = inspections[side]?.frame;
          return inspection?.id === id ? inspection : null;
        },
        async saveDecoderInspection({ side, id, path, selectedCell }) {
          const frozen = EYES.includes(side) ? inspections[side] : undefined;
          const inspection = frozen?.frame;
          if (inspection?.id !== id) throw new Error("The frozen frame changed while the save dialog was open");
          if (!isAbsolute(path)) throw new Error("Choose an absolute image path");
          const output = extname(path).toLowerCase() === ".png" ? path : `${path}.png`;
          const sidecar = `${output.slice(0, -4)}.json`;
          const directory = await mkdtemp(join(dirname(output), ".decoder-inspection-"));
          try {
            const { pixels, source, channels, ...info } = inspection;
            const requested = selectedCell === undefined ? inspection.selectedCell : selectedCell;
            const selection = requested && info.cells.some(cell =>
              cell.row === requested.row && cell.column === requested.column) ? requested : null;
            const png = join(directory, "frame.png");
            const json = join(directory, "frame.json");
            const encoding = await writeFramePng(png, pixels, source.width, source.height, channels,
              inspection.kind === "checker" ? 16 : 8);
            const accessories = await frozen?.accessories;
            await writeFile(json, JSON.stringify({
              schema: "foveacam.decoder-inspection.v1",
              side, source, channels, ...info,
              selectedCell: selection,
              ...(inspection.kind === "checker" ? encoding : { png_bit_depth: 8 }),
              inversion_applied_to_samples: false,
              ...(accessories ? { accessories: accessories.document } : {}),
            }, captureJsonReplacer, 2));
            await rename(png, output);
            await rename(json, sidecar);
            return output;
          } finally {
            await rm(directory, { recursive: true, force: true });
          }
        },
        async setDecoderPsfVisible({ visible }) {
          if (typeof visible !== "boolean") return;
          if (!visible) psfFocus.L = psfFocus.R = null;
          if (visible === decoders.psfVisible) return;
          decoders.psfVisible = visible;
          pushRingEnabled();
        },
        async setDecoderPsfFocus({ side, selectedCell, requestId }) {
          if (!EYES.includes(side)) return;
          if (selectedCell && (!Number.isInteger(selectedCell.row) || !Number.isInteger(selectedCell.column))) return;
          if (requestId !== undefined && !Number.isSafeInteger(requestId)) return;
          const current = psfFocus[side];
          if (current?.requestId === requestId && samePsfSelection(current?.selectedCell ?? null, selectedCell)) return;
          psfFocus[side] = selectedCell ? { selectedCell, requestId } : null;
          const node = decoderNodes[side];
          if (decoders.psfVisible && node?.kind === "checker") node.worker.sendParams({ psfFocus: { ...psfFocus } });
        },
        async setCheckerCapture({ side, armed, count }) {
          if (!EYES.includes(side)) throw new Error("Unknown checker eye");
          const current = s.state.checker_capture[side];
          if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > MAX_CHECKER_SAMPLES))
            throw new Error(`Checker sample count must be 1–${MAX_CHECKER_SAMPLES}`);
          if (armed !== undefined && typeof armed !== "boolean") throw new Error("Invalid checker capture setting");
          s.setState("checker_capture", {
            ...s.state.checker_capture,
            [side]: { armed: armed ?? current.armed, count: count ?? current.count },
          });
          preferences.save("checker_capture");
        },
        async patchDisplayProfile({ side, patch }) {
          if (side !== "L" && side !== "R") throw new Error("Unknown display eye");
          patchDisplay(side, patch);
        },
        async setDisplayLinked({ linked, source }) {
          if (source !== "L" && source !== "R") throw new Error("Unknown display eye");
          if (linked === s.state.display_synced) return;
          s.setState("display_synced", linked);
          if (linked) patchDisplay(source, s.state.display_profiles[source], true);
          saveDisplay();
          void queueScanOp(() => applyProfileGainNow());
        },
        async setScanLinked({ linked, source }) {
          if (source !== "L" && source !== "R") throw new Error("Unknown scan eye");
          setScanLinked(linked, source);
        },
        async resetZigzagAmplitude({ side, axis }) {
          if (!EYES.includes(side)) throw new Error("Unknown scan eye");
          if (axis !== 0 && axis !== 1) throw new Error("Unknown Zigzag axis");
          const key = ZIGZAG_AMPLITUDE_KEYS[axis];
          if (s.state.scan_synced) {
            zigzagAmplitudeManual.L[key] = false;
            zigzagAmplitudeManual.R[key] = false;
          } else zigzagAmplitudeManual[side][key] = false;
          acceptScanProfiles(withZigzagDefaults(s.state.scan_profiles, s.state.scan_synced));
          saveScan();
          publishScanGeometry();
        },
        async steerEye({ side, pos }) {
          if (!triple || (side !== "L" && side !== "R")) return;
          if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
          targetingEpoch++;
          stopVergenceNow();
          const current = centerAngles()[side === "L" ? "l" : "r"];
          const desired = triple.conv.V2A[side](pos);
          eyeTrim[side] = {
            x: eyeTrim[side].x + desired.x - current.x,
            y: eyeTrim[side].y + desired.y - current.y,
          };
          publishScanGeometry();
          motion?.steerable();
        },
        async steer(px) {
          targetingEpoch++;
          setTargetFromPixel(px);
          motion?.steerable();
        },
        async finishSteer() {
          if (!scanAllowed || scanActive || startsPending || !triple)
            return false;
          const epoch = targetingEpoch;
          const t = triple;
          let ok = false;
          await queueScanOp(async () => {
            if (
              epoch !== targetingEpoch ||
              !scanAllowed ||
              scanActive ||
              startsPending ||
              triple !== t
            )
              return;
            ok = startVergenceNow("automatic");
            if (ok) armAutomaticVergenceDeadline(epoch);
          });
          return ok;
        },
        async startVergence() {
          requestManualVergence();
          motion?.steerable();
          // On the scan ops' FIFO chain: engaging must not interleave with a
          // start/stop that is re-arming the same leases.
          let ok = false;
          await queueScanOp(async () => {
            ok = startVergenceNow();
            if (!ok)
              report(
                "mirror-link",
                `auto vergence refused: ${vergenceBlocked?.title ?? "not ready"}`,
                "warning",
              );
          });
          return ok;
        },
        async stopVergence() {
          targetingEpoch++;
          clearAutomaticVergenceDeadline();
          await queueScanOp(async () => stopVergenceNow());
        },
        async holdDof(held) {
          dofHeld = held;
          if (!held) seedDofFromState();
        },
        async startScan(_arg, ctx) {
          targetingEpoch++;
          clearAutomaticVergenceDeadline();
          if (scanActive) return true;
          const signal = ctx?.signal;
          startsPending++;
          let ok = false;
          try {
            await queueScanOp(async () => {
              if (signal?.aborted) return;
              if (vergenceOwner === "automatic") stopVergenceNow();
              ok = await startScanNow(signal);
            });
          } finally {
            startsPending--;
          }
          if (!ok && signal) {
            signal.throwIfAborted();
            throw new ConnectorError("refused", scanBlocked?.title ?? "The scan did not start.");
          }
          return ok;
        },
        async stopScan() {
          // The request is visible to a start/restart ALREADY in flight (it
          // must not send its START); it clears when this stop op runs, so a
          // start commanded after it proceeds normally.
          stopsPending++;
          stopWaiting?.();
          await queueScanOp(async () => {
            stopsPending--;
            await stopScanNow();
          });
          publishScanBlocked(null);
        },
        getConfig: connectorCommands.getConfig,
        setConfig: connectorCommands.setConfig,
        capture: connectorCommands.capture,
        async annotate({ note }) {
          if (!recording.node) throw new ConnectorError("not_recording", "No recording is running.");
          recording.node.postAccessories({ kind: "note", note, at: Date.now(), atSteadyNs: hostNowNs().toString() });
        },
        ...captureRecordCommands(() => captureHelper, recording),
        async stagePreviewCapture(snapshot) {
          if (!captureHelper) throw new Error("Capture not ready");
          await captureHelper.stagePreviewCapture(snapshot);
        },
      },
      moves: ["startScan", "setConfig"],
      expose(_state, telemetry) {
        return {
          getConfig: null, setConfig: null, startScan: null, stopScan: null,
          capture: !telemetry.scan ? "scan stopped" : telemetry.recording_active ? "a recording is running" : null,
          annotate: telemetry.recording_active ? null : "no recording is running",
        };
      },
      busy() {
        if (captureHelper?.saving) return "capture in progress";
        return captureRecordBusy(captureHelper, recording);
      },
    };
  });
  return Object.assign(session, { closeCheckerCollections });
}
