import { zigzagMetadata, rasterTiming } from "./raster-timing";
import { OpticalLock, applyPhaseSample, phaseSamplingPlan, trimAtCycle } from "./optical-lock";
import { createRasterStackPipe, type RasterStackPipeSeam } from "@orchestrator/raster-stack-pipe";
import { createAlternatingPipe, type AlternatingPipeSeam } from "@orchestrator/alternating-pipe";
import type { Brick } from "@orchestrator/brick";
import { captureJsonReplacer } from "@lib/capture-preview";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import type { CheckerDecoderOptions, CheckerReadout } from "@lib/checker-decoder";
import type { DecoderInspection, DecoderInspectionRequest } from "@lib/decoder-inspection";
import { samePsfSelection, type DecoderPsfFocus } from "@lib/decoder-psf";
import { writeFramePng } from "@orchestrator/frame-png";
import { createCheckerCollections, type CheckerCollectionSource } from "./checker-collections";
import { decoderAxes, projectedDecoderAxis } from "./decoder-axis";
import { DecoderEpoch } from "@lib/decoder-epoch";
// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MirrorLink session — a calibrated L/C/R triple whose two fovea mirrors trace a
// fast periodic SCAN PATTERN (ellipse / line / triangle / sawtooth) around a
// hand-aimed center. The pattern runs on the MCU as the controller node's
// uploaded trajectory, whose markers trigger both fovea exposures at exact
// phases (the trigger pulse IS the exposure window); the triangle's
// falling-sweep frames are flipped by a per-eye flip brick, and the fovea views
// are rectified with the mirrors' nominal pose. A stripped manual-control: no
// set-points, no split, no display worker. Behavior spec:
// docs/spec/application/mirror-link.md.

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
import {
  controllerNode,
  expectedTriggerNs,
  startPacer,
  trajectoryNodeId,
  type PositionInput,
} from "@orchestrator/controller-node";
import {
  DisposerBag,
  publishSerials,
  releaseLeases,
} from "@orchestrator/session-resources";
import {
  ORIGIN_POS,
  radians,
  VOLT_TELEMETRY_INTERVAL_MS,
} from "@orchestrator/fovea-pipeline";
import {
  activeController,
} from "@orchestrator/controller";
import {
  disableHardwareTrigger,
  enableHardwareTrigger,
} from "@orchestrator/camera-trigger";
import { report } from "@orchestrator/diagnostics";
import { expectedMirrorTiming, mirrorMotionLimits } from "@lib/mirror-timing";
import { read, update } from "@orchestrator/store-hub";
import {
  MIRROR_LINK_PREFERENCES,
  readPreferences,
  normalizeDisplayProfile,
  validGain,
  ZIGZAG_AMPLITUDE_KEYS,
  type ZigzagAmplitudeManual,
} from "./preferences";
import { IndependentScanRun, assembleEyeScan, compileEyeScanWaveform, eyeScanWaveformKey, eyeFlipTolerance, eyeScanScope, eyeScanVoltageMetadata, freezeEyeScan, type EyeScanBuild, type EyeScanLane, type EyeScanWaveform, type ScanScope } from "./independent-scan";
import { defaultScanAmplitude, defaultZigzagAmplitude, maximumScanAmplitude, verticalScanFov } from "./amplitude";
import { clampScanProfileHz, scanMaxHz, rasterMaxHz, zigzagCadenceWarning } from "./scan-controls";
import { zigzagZone } from "./zigzag";
import { delayedProfileMarkers, profilePath, profileWindowMarkers, profileWindowPaths, scanDefinition, timedProfileWindowMarkers, profilePhaseRad } from "./scan-definition";
import { validateFourierScan } from "./periodic";
import { clampAutoVergenceTimeout } from "./vergence-timeout";
import {
  advertiseHomographyUndistortPipe,
  advertiseUndistortPipe,
  retireUndistortPipe,
  type UndistortPipeSeam,
} from "@orchestrator/undistort-pipe";
import { pushHomography } from "core/Aravis";
import { createRawRecording } from "@orchestrator/raw-recording";
import { blinkCodeTelemetry, captureTelemetryResource, type CaptureTelemetryResource } from "@orchestrator/external-telemetry";
import {
  CAPTURE_RING_DEPTH,
  createCaptureHelper,
  rawTripleShot,
  type CaptureHelper,
} from "@orchestrator/capture-helper";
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
import { makeMat } from "@lib/mat";
import type { RingReadout } from "@lib/ring-code";
import { leasePipe, type PipeBroker, type PipeLease } from "@orchestrator/pipe-session";
import { rawPipeSpec, type RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import { cameraPipeSpec, type CameraLease } from "@orchestrator/registry";
import { createTriggerOpChain } from "@lib/trigger-sync";
import { slewStep, type SlewPair } from "@lib/slew";
import {
  deriveFoveaIntrinsics,
  distanceToVerge,
  vergeToDistance,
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
import {
  createScalePipe,
  type ScaleHandle,
  type ScalePipeSeam,
} from "@orchestrator/scale-pipe";
import {
  createFlipPipe,
  type FlipAnchor,
  type FlipHandle,
  type FlipProbe,
  type FlipPipeSeam,
} from "@orchestrator/flip-pipe";
import {
  foveaTileSize,
  matchMagnification,
  recordTarget,
  seedVergence,
  stepVergence,
  targetAtEpoch,
  type ScopeProjection,
  type TargetSample,
  type VergenceControllers,
  type VergenceSeed,
} from "@lib/vergence/vergence";
import { matchPartnerStale } from "@lib/vergence/match-join";
import {
  SHIFT_LIMIT_DEG,
  VERGE_MIN_DISTANCE_MM,
  VSHIFT_LIMIT_DEG,
  type VergenceTuning,
} from "@lib/vergence/tuning";
import { RECT, VEC } from "@lib/util/geometry";
import type { TemplateMatchValues } from "@orchestrator/template-match-kernel";
import { trajectoryGraceUs } from "@orchestrator/trajectory-grace";
import { hostNowNs } from "@orchestrator/time-align";
import { PID, PID2D } from "@lib/pid";
import { deg } from "@lib/util/math";
import { RollingStats } from "@lib/util/rolling";
import type { Point2d, Rect, Size } from "core/Geometry";
import type { Pos } from "@lib/controller-codec";
import {
  MAX_CHECKER_SAMPLES,
  mirrorLink,
  type ScanMode,
  type EyeDisplayProfile,
  type EyeDisplayPatch,
  type DecoderKind,
  type ScanProfile,
  type ScanTelemetry,
  type ScanWindow,
  type TrajectoryTelemetry,
} from "./contract";

import {
  activeWindows,
  SCAN_MODES,
  normalizeScanPhase,
  normalizeScanProfile,
  normalizeExposureDelayUs,
  scanProfileFromState,
  splitScanProfiles,
  SCAN_PROFILE_KEYS,
  clampWindow,
  flipRebuildNeeded,
  isScanMode,
  invertOffset,
  minExposureEndSpacingUs,
  normalizeAxisDeg,
  sameWindowValue,
  SCAN_AMP_RANGE,
  SCAN_RATIO_RANGE,
  scanAngles,
  WINDOW_MAX,
} from "./scan";
import {
  applyTriggeredTiming,
  exposureMismatch,
  readoutSpacingUs,
  readTimingLimits,
  restoreTiming,
  snapshotTiming,
  UNKNOWN_LIMITS,
  type TimingLimits,
  type TimingSnapshot,
  type TriggeredTiming,
} from "./exposure";
import {
  applyGain,
  intersectRanges,
  restoreGain,
  snapshotGain,
  type GainSnapshot,
} from "./gain";

const SIDES = ["L", "R"] as const;
type Side = (typeof SIDES)[number];

/** A window from whatever a client wrote, clamped (spec §exposure-windows). */
const windowFrom = (v: unknown): ScanWindow =>
  Array.isArray(v) && v.length === 2
    ? clampWindow([Number(v[0]), Number(v[1])])
    : [0, WINDOW_MAX];
/** Window equality up to float noise (scan.ts `sameWindowValue`): a clamp's
 *  ULP nudge is not a change worth a write-back. */
const sameWindow = sameWindowValue;

/** Points per drawn scan path — dense enough that the polyline reads as an
 *  ellipse at PosView scale, cheap enough to republish on every slider nudge. */
const SCAN_PATH_SAMPLES = 48;

/** Voltage envelope assumed while no controller is bound (controller.dv). */
const DEFAULT_DV = 170.0;

/** Lead between building the START and the trajectory's EXPLICIT host-ns
 *  start instant: the START must reach the MCU before it is due (a past
 *  `t_start` would join in progress and lose the exact-lateness reference). */

/** Live restart throttle (spec §actuation): at most one lane restart per this,
 *  latest geometry wins. */
const REPLACE_INTERVAL_MS = 100;

/** No-exposure watchdog: a run with no OK marker push for this many periods
 *  warns once (spec §exposure-windows). */
const NO_OK_PERIODS = 2;

/** Unmatched-flip watchdog (spec §triangle-flip): over the last two periods
 *  (at least this long, so a slow scan still averages a few frames), more than
 *  this fraction of the flipped + unmatched frames being unmatched warns once
 *  per run; fewer frames than the floor never judge. */
const FLIP_WINDOW_MIN_MS = 500;
const UNMATCHED_WARN_FRACTION = 0.05;
const FLIP_WINDOW_MIN_FRAMES = 8;

/** Reasons `ScanTelemetry.mismatch_reason` names (spec §exposure-windows). */
const MISMATCH = {
  timedClamp: "Timed exposure clamped to the camera's exposure range",
  timedUnequal:
    "unequal windows: Timed exposure gives both the rising window's length",
  timedOverrun: "Timed exposure would run into the next trigger",
  rate: "trigger rate above the camera's maximum frame rate",
  readout: "exposures closer than the sensor readout",
  flip: "exposure windows too close for reliable flipping at this frequency",
  clockLapsed: "controller clock calibration lapsed",
} as const;

/** Physical saturation limits for the vergence DOF, in radians (the shared
 *  degree constants). The drawer's Verge/Shift sliders ARE these DOF, so their
 *  ranges are the controllers' limits (spec §targeting). */
const SHIFT_LIMIT = radians(SHIFT_LIMIT_DEG);
const VSHIFT_LIMIT = radians(VSHIFT_LIMIT_DEG);
/** Capture-epoch target ring capacity (>1 s of writes) + the control-dt cap in
 *  frame-units — disparity-scope's values (spec §control-law). */
const TARGET_RING_CAP = 256;
const DT_MAX_FRAMES = 4;
/** `seedVergence`'s parallel-ray guard (spec §seed-space). */
const SEED_PARALLEL_EPS = 1e-9;
/** Below this a `verge`/`shift` state write is the loop's own mirror, not a
 *  manual slider move — no re-seed. */
const DOF_EPS = 1e-9;

const errorLine = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).split("\n", 1)[0];

export default function mirrorLinkSession(
  broker: PipeBroker,
  undistortSeam: UndistortPipeSeam,
  rawPipes: RawPipeRegistry,
  sliceSeam: SlicePipeSeam,
  scaleSeam: ScalePipeSeam,
  compressSeam?: CompressPipeSeam,
  flipSeam?: FlipPipeSeam,
  alternatingSeam?: AlternatingPipeSeam,
  rasterStackSeam?: RasterStackPipeSeam,
): ServerSession<typeof mirrorLink> & { closeCheckerCollections(): Promise<void> } {
  let closeCheckerCollections!: () => Promise<void>;
  const session = defineResourceSession("mirror-link", mirrorLink, (s) => {
    let triple: CalibratedTriple | null = null;
    let posInput: PositionInput | null = null;
    let stopActuation: (() => void) | null = null;

    const now = () => performance.now();

    // Scan CENTER — always whatever `steer` last set (spec §targeting).
    let target: Point2d = { x: 0, y: 0 };
    let targetAngle: Point2d = { x: 0, y: 0 };

    // Latest commanded voltages (the idle pose; held while the MCU scans).
    const volts: { L: Pos; R: Pos } = {
      L: { ...ORIGIN_POS },
      R: { ...ORIGIN_POS },
    };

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

    /** Per-eye angles for a scan offset (zero offset = the idle/center pose).
     *  At zero offset this IS `followTarget`'s forward map (@lib/vergence) —
     *  the vergence loop's output and the scan ride ONE chain. */
    const eyeTrim = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } };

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

    function voltsFor(angles: { l: Point2d; r: Point2d }): SlewPair {
      if (!triple) return { l: { ...ORIGIN_POS }, r: { ...ORIGIN_POS } };
      return { l: triple.conv.A2V.L(angles.l), r: triple.conv.A2V.R(angles.r) };
    }

    /** The offset-free per-eye angles (spec §targeting). */
    const centerAngles = (): { l: Point2d; r: Point2d } =>
      anglesAt({ x: 0, y: 0 });
    /** ...and as volts — the slew goal while idle and the L_PX/R_PX source. */
    const centerVolts = (): SlewPair => voltsFor(centerAngles());

    /** The scan's center ray in the WIDE angular frame — `A0 + pan`, the point
     *  every pattern offset rides on (spec §targeting); `pan` is 0 unless auto
     *  vergence is engaged. */
    function scanCenterAngle(): Point2d {
      const p = heldDof().pan;
      return { x: targetAngle.x + p.x, y: targetAngle.y + p.y };
    }

    /** The pattern family the state asks for (anything else reads as the
     *  ellipse; the `scan_mode` watch writes it back). */
    const scanMode = (): ScanMode =>
      isScanMode(s.state.scan_mode) ? s.state.scan_mode : "ellipse";

    /** The pattern's shape parameters, sanitized (spec §scan-patterns). */
    let amplitudeMax: number = SCAN_AMP_RANGE.max;
    let scanMaxRates: Record<Side, number | null> | null = null;
    let calibratedDelayUs = 0;
    let motionLimits = mirrorMotionLimits(undefined);

    function updateControlDelay(t: CalibratedTriple) {
      const controller = activeController();
      const timing = expectedMirrorTiming(controller?.serialNumber, t.leases);
      motionLimits = mirrorMotionLimits(timing);
      calibratedDelayUs = timing?.triggerDelayUs ?? 0;
      s.telemetry({ scan_control_delay_us: calibratedDelayUs });
    }

    function effectiveProfile(profile: ScanProfile): ScanProfile {
      const snake = !profile.scan_fourier && profile.scan_mode === "zigzag";
      const saw = !profile.scan_fourier && profile.scan_mode === "sawtooth";
      return {
        ...profile,
        snake_control_delay_us: snake ? profile.snake_control_delay_us ?? calibratedDelayUs : null,
        saw_control_delay_us: saw ? profile.saw_control_delay_us ?? calibratedDelayUs : null,
        alternating: saw && profile.alternating,
      };
    }

    function patternParams(): { axis: number; amp: number; ratio: number } {
      const amp = Number.isFinite(s.state.scan_amp) ? s.state.scan_amp : 0;
      const ratio = Number.isFinite(s.state.scan_ratio)
        ? s.state.scan_ratio
        : 1;
      return {
        axis: normalizeAxisDeg(s.state.scan_axis_deg),
        amp: Math.min(Math.max(amp, SCAN_AMP_RANGE.min), amplitudeMax),
        ratio: Math.min(
          Math.max(ratio, SCAN_RATIO_RANGE.min),
          SCAN_RATIO_RANGE.max,
        ),
      };
    }

    /** Wide-px projection of a commanded volt; {0,0} uncalibrated (A2P.C needs
     *  the center intrinsic). */
    function projectPx(side: Side, v: Pos): Point2d {
      if (!triple?.undistort) return { x: 0, y: 0 };
      return triple.conv.A2P.C(triple.conv.V2A[side](v), false);
    }

    /** Commanded volts are clamped to the controller's envelope before they
     *  reach the wire (controller-codec); the drawn path says the same. */
    function clampVolt(v: Pos): Pos {
      const controller = activeController();
      const lim = controller?.trajectoryVoltageLimit ?? controller?.dv ?? DEFAULT_DV;
      return {
        x: Math.min(Math.max(v.x, -lim), lim),
        y: Math.min(Math.max(v.y, -lim), lim),
      };
    }
    /** The scan's DRAWABLE geometry (spec §views): the commanded path in volt
     *  space per eye, and — calibrated — the same path and its exposed windows
     *  in wide px, all off the EXACT chain the trajectory is built from. Recomputed on every input that moves or reshapes the
     *  pattern — never per pacer tick — and, while scanning, the same inputs
     *  schedule the throttled lane restart. */
    function publishScanGeometry(): void {
        if (reconcileScanProfiles()) persistPreferences("scan_profiles");
        profileAmplitudes = { L: s.state.scan_profiles.L.scan_amp, R: s.state.scan_profiles.R.scan_amp };
        const t = triple;
        if (!t) {
            s.telemetry({
                scan_path: { L: [], R: [] },
                scan_path_px: [],
                scan_path_closed: false,
                scan_zone: { L: null, R: null },
                scan_zone_px: null,
                scan_window_px: [],
                scan_center_px: { x: 0, y: 0 },
                scan_scope: { L: null, R: null },
            });
            return;
        }
        pushNominalH();
        const primary = s.state.scan_profiles.L;
        const zoneL = zigzagZone(primary);
        const path = zoneL ? null : profilePath(primary, SCAN_PATH_SAMPLES);
        const paths: Record<Side, Pos[]> = { L: [], R: [] };
        const zones: Record<Side, Pos[] | null> = { L: null, R: null };
        const project = (o: Point2d, invert: boolean) => voltsFor(anglesAt(invertOffset(o, invert)));
        if (s.state.scan_synced) {
            const output = zoneL ? { L: [], R: [] } as Record<Side, Pos[]> : paths;
            for (const o of zoneL ?? path?.offsets ?? []) {
                const { l, r } = project(o, s.state.scan_invert);
                output.L.push(clampVolt(l));
                output.R.push(clampVolt(r));
            }
            if (zoneL) {
                zones.L = output.L;
                zones.R = output.R;
            }
        } else {
            for (const side of SIDES) {
                const p = s.state.scan_profiles[side];
                const zone = side === "L" ? zoneL : zigzagZone(p);
                const offsets = zone ?? (side === "L" ? path?.offsets ?? [] : profilePath(p, SCAN_PATH_SAMPLES).offsets);
                const projected = offsets.map(o => {
                    const v = project(o, p.scan_invert);
                    return clampVolt(side === "L" ? v.l : v.r);
                });
                if (zone) zones[side] = projected;
                else paths[side] = projected;
            }
        }
        let zonePx: Point2d[] | null = null;
        let pathPx: Point2d[] = [];
        let windowPx: Point2d[][] = [];
        let centerPx: Point2d = { x: 0, y: 0 };
        if (t.undistort) {
            const c = scanCenterAngle();
            const px = (o: Point2d): Point2d => t.conv.A2P.C({ x: c.x + o.x, y: c.y + o.y }, false);
            const project = (o: Point2d) => px(invertOffset(o, s.state.scan_invert));
            zonePx = zoneL?.map(project) ?? null;
            pathPx = path?.offsets.map(project) ?? [];
            windowPx = appliedWindowPx(px);
            centerPx = px({ x: 0, y: 0 });
        }
        // ONE patch: the path, its closing rule and its center travel together,
        // so the renderer never pairs a new path with an old rule.
        s.telemetry({
            scan_path: paths,
            scan_path_px: pathPx,
            scan_path_closed: path?.closed ?? true,
            scan_zone: zones,
            scan_zone_px: zonePx,
            scan_window_px: windowPx,
            scan_center_px: centerPx,
        });
        if (!scanActive) publishScanScope();
        scheduleReplace();
    }

    const publishedScopes: Partial<Record<Side, { built: EyeScanBuild; scope: ScanScope }>> = {};
    function publishScanScope(builds?: Record<Side, EyeScanBuild>): void {
        if (!triple) {
            delete publishedScopes.L; delete publishedScopes.R;
            s.telemetry({ scan_scope: { L: null, R: null } }); return;
        }
        const scope = {} as Record<Side, ScanScope>;
        let changed = false;
        for (const side of SIDES) {
            try {
                const built = builds?.[side] ?? compiledEyeScan(side);
                if (publishedScopes[side]?.built === built) {
                    scope[side] = publishedScopes[side]!.scope;
                    continue;
                }
                scope[side] = eyeScanScope(built);
                publishedScopes[side] = { built, scope: scope[side] };
                changed = true;
            } catch (e) {
                delete publishedScopes[side];
                scope[side] = { calibrated: true, error: errorLine(e), periodUs: scanDefinition(s.state.scan_profiles[side]).periodUs,
                    neutral: clampVolt(centerVolts()[side === 'L' ? 'l' : 'r']), points: [], markers: [], compilation: null };
                changed = true;
            }
        }
        if (changed) s.telemetry({ scan_scope: scope });
    }

    const compiledScans: Partial<Record<Side, { key: string; built: EyeScanBuild }>> = {};
    const compiledWaveforms: Partial<Record<Side, { key: string; waveform: EyeScanWaveform }>> = {};
    const compiledContexts = new WeakMap<EyeScanBuild, object>();
    let compiledTriple: CalibratedTriple | null | undefined;
    /** One calibrated compilation serves idle scope and repeated start/arm builds. */
    function compiledEyeScan(side: Side): EyeScanBuild {
        if (compiledTriple !== triple) {
            compiledTriple = triple;
            delete compiledScans.L; delete compiledScans.R;
            delete compiledWaveforms.L; delete compiledWaveforms.R;
        }
        const profile = effectiveProfile(normalizeScanProfile(s.state.scan_profiles[side], scanProfileFromState(s.state)));
        const maxHz = scanMaxRates && scanMaxHz(scanMaxRates, s.state.scan_synced, side);
        const { periodUs } = !profile.scan_fourier && profile.scan_mode === "zigzag" ? rasterTiming(profile) : scanDefinition(profile);
        if (maxHz !== null && 1e6 / periodUs > maxHz)
            throw new Error(`${side} camera's maximum frame rate (${maxHz} Hz) is below the minimum scan frequency`);
        const c = activeController(), timing = splitTiming[side];
        const pulse = timing?.exposure_mode === 'Timed' ? timing.exposure_us : null;
        const aim = { target_angle: { ...targetAngle }, held_dof: structuredClone(heldDof()),
            baseline_mm: s.state.baseline, eye_trim_rad: structuredClone(eyeTrim) };
        const waveformKey = JSON.stringify([eyeScanWaveformKey(profile), aim, motionLimits,
            c != null, c?.trajectoryBiasVolts, c?.trajectoryVoltageLimit ?? c?.dv ?? DEFAULT_DV]);
        const key = JSON.stringify([waveformKey, profile, pulse]);
        const cached = compiledScans[side];
        if (cached?.key === key) return cached.built;
        let waveform = compiledWaveforms[side]?.key === waveformKey ? compiledWaveforms[side]!.waveform : null;
        if (!waveform) {
            waveform = compileEyeScanWaveform(side, profile, offset => {
                const v = voltsFor(anglesAt(offset)); return { left: v.l, right: v.r };
            }, { ...motionLimits, uniform: c != null, terminalEndpoint: c != null, biasVolts: c?.trajectoryBiasVolts, voltageLimit: c?.trajectoryVoltageLimit ?? c?.dv ?? DEFAULT_DV });
            compiledWaveforms[side] = { key: waveformKey, waveform };
        }
        const built = assembleEyeScan(side, profile, waveform, pulse);
        compiledContexts.set(built, aim);
        compiledScans[side] = { key, built };
        return built;
    }

    function appliedWindowPx(px: (o: Point2d) => Point2d): Point2d[][] {
        const p = s.state.scan_profiles.L;
        if (!p.scan_fourier && p.scan_mode === "zigzag") return [];
        const reset = appliedScans.L?.compilation.resetDurationUs ?? (activeController()?.connected ? 0 : 1);
        const raw = profileWindowMarkers(p, reset);
        const timing = splitTiming.L;
        const nominal = timing?.exposure_mode === "Timed" ? timedProfileWindowMarkers(p, raw, timing.exposure_us, reset).markers : raw;
        const markers = p.scan_fourier ? delayedProfileMarkers(p, nominal) : nominal;
        return profileWindowPaths(p, markers, SCAN_PATH_SAMPLES, reset).map(seg => seg.map(o => px(invertOffset(o, p.scan_invert))));
    }

    /** The applied Timed exposure moved (arm, retime, disarm) without a
     *  geometry input: republish the drawn windows alone. */
    function publishAppliedWindows(): void {
        const t = triple;
        if (!t?.undistort)
            return;
        const c = scanCenterAngle();
        s.telemetry({
            scan_window_px: appliedWindowPx((o) => t.conv.A2P.C({ x: c.x + o.x, y: c.y + o.y }, false)),
        });
    }

    function setTargetFromPixel(px: Point2d): void {
        eyeTrim.L = { x: 0, y: 0 };
        eyeTrim.R = { x: 0, y: 0 };
        target = px;
        targetAngle = triple?.undistort
            ? triple.undistort.angular([px], false)[0]
            : { x: 0, y: 0 };
        // Every target write feeds the capture-epoch ring (spec §control-law) —
        // the join pairs each matched frame with the target as of ITS capture.
        recordTarget(targetRing, { t: Number(hostNowNs()), target }, TARGET_RING_CAP);
        // A steer RE-REFERENCES the loop: the new ray is the new intent, so the
        // accumulated common-mode correction is dropped (the drag re-affirm
        // semantics) and the match strip follows the new center.
        pan.value = { x: 0, y: 0 };
        steerStrip();
        s.telemetry({ target, target_angle: targetAngle });
        publishScanGeometry();
    }

    // --- scan lifecycle (spec §lifecycle) ----------------------------------
    // Session-local INTENT: never persisted, never auto-resumed on re-entry.
    // The pattern runs on the MCU as THE controller node's uploaded trajectory
    // (spec §actuation); its markers trigger both foveas at exact phases and
    // each OK marker push comes back with trusted timestamps.
    let scanActive = false;

    // Invalidates a queued drag-release engagement when intent changes.
    let targetingEpoch = 0;

    let startsPending = 0;

    /** False from idle start until the next activate: a queued start must not
     *  re-arm the cameras while teardown drains. */
    let scanAllowed = false;

    /** `stopScan` commands whose stop op has not run yet. Non-zero means a stop
     *  was REQUESTED: a start/restart in flight must not send its START (spec
     *  §lifecycle). A count, not a boolean, so two quick stops cannot clear
     *  each other's request. */
    let stopsPending = 0;

    /** FIFO mutex over the lease timing config AND the trajectory: a fast
     *  toggle must not interleave an apply with an in-flight restore, nor two
     *  restarts (manual-control's idiom). */
    const queueScanOp = createTriggerOpChain((e) => console.error("[mirror-link] scan op failed:", e));

    /** `scan_blocked` + its kind, always together: a Start refusal is
     *  `refused`, an abort of a running scan `stopped`; null clears both. */
    function publishScanBlocked(reason: null): void;

    function publishScanBlocked(reason: string, kind: "refused" | "stopped"): void;

    function publishScanBlocked(reason: string | null, kind: "refused" | "stopped" | null = null): void {
        s.telemetry({
            scan_blocked: reason,
            scan_blocked_kind: reason === null ? null : kind,
        });
    }

    /** Local mirror of the published `scan` readout — the runtime doesn't hand
     *  back the last telemetry object, and capture metadata reads it. */
    let activeScan: ScanTelemetry | null = null;

    function patternWindows(profile: ScanProfile): ScanWindow[] {
      if (profile.scan_fourier) return [profile.scan_window];
      if (profile.scan_mode === "ellipse") return [[0, 0.5]];
      if (profile.scan_mode === "zigzag")
        return profileWindowMarkers(profile).map(({ tOffsetUs, pulseUs }) =>
          [tOffsetUs / profile.zigzag_period_us, (tOffsetUs + pulseUs) / profile.zigzag_period_us]);
      return activeWindows(profile.scan_mode, profile);
    }

    // -- perf.trajectory -----------------------------------------------------
    const pushes = { ok: 0, timeout: 0, busy: 0, other: 0 };

    let latenessUs = 0;

    /** No OK push for {@link NO_OK_PERIODS} periods of the active run — the
     *  no-OK watchdog's condition, `perf.trajectory.stalled` (see
     *  {@link watchNoOk}). */
    let stalled = false;

    /** Flip counters for THIS run: `base` holds what retired bricks counted
     *  (a tolerance change or a restart rebuilds them), `flipCounts` is base +
     *  the live bricks' own counters (spec §triangle-flip). */
    const flipBase = {
        flipped: { L: 0, R: 0 },
        unmatched: { L: 0, R: 0 },
    };

    const flipCounts = {
        flipped: { L: 0, R: 0 },
        unmatched: { L: 0, R: 0 },
    };

    /** Last matched-frame skew per eye (µs) — kept across probes that matched
     *  nothing (the brick reports 0 then, which is not a measurement). */
    let flipSkewUs = { L: 0, R: 0 };

    /** Each live brick's counters at the previous probe (matched-delta gate). */
    const lastProbe: Partial<Record<Side, {
        frames: number;
        unmatched: number;
    }>> = {};

    /** Summed flip counters over recent probes — the unmatched watchdog's window. */
    let flipWindow: {
        at: number;
        flipped: number;
        unmatched: number;
    }[] = [];

    // Each failure family warns once per run.
    let warnedNoOk = false;

    let warnedUnmatched = false;

    let warnedMismatch = false;

    /** A new scan: counters and once-per-run warnings start over. Called by
     *  `startScanNow` only (and on idle) — a restart / brick rebuild within a
     *  run keeps counting. */
    function resetRunStats(): void {
        pushes.ok = pushes.timeout = pushes.busy = pushes.other = 0;
        latenessUs = 0;
        stalled = false;
        flipBase.flipped = { L: 0, R: 0 };
        flipBase.unmatched = { L: 0, R: 0 };
        flipCounts.flipped = { L: 0, R: 0 };
        flipCounts.unmatched = { L: 0, R: 0 };
        flipSkewUs = { L: 0, R: 0 };
        flipWindow = [];
        warnedNoOk = warnedUnmatched = warnedMismatch = false;
    }

    function trajectoryPerf(): TrajectoryTelemetry {
        return {
            running: scanActive && !!splitRun?.active,
            pushes: { ...pushes },
            lateness_us: latenessUs,
            flipped: { ...flipCounts.flipped },
            unmatched: { ...flipCounts.unmatched },
            skew_us: { ...flipSkewUs },
            flip_tolerance_us: flips.L || flips.R ? Number(flipToleranceNs) / 1000 : 0,
            stalled: scanActive && stalled,
        };
    }

    /** The controller clock's calibration lapsed mid-scan (two missed 30 s
     *  re-pings): every timestamp the scan scores rides that offset, so it is
     *  a `mismatch_reason` — not a stop (the MCU's own phase is unaffected).
     *  Re-evaluated at the telemetry throttle; republished on a change. */
    let clockLapsed = false;

    function watchClock(): void {
        const lapsed = activeController()?.clockCalibrated === false;
        if (lapsed === clockLapsed)
            return;
        clockLapsed = lapsed;
        if (splitRun?.active && splitRun.lanes.L && splitRun.lanes.R)
            publishSplitReadouts({ L: splitRun.lanes.L.built, R: splitRun.lanes.R.built });
        else
            publishScanTelemetry();
    }

    /** No OK push for {@link NO_OK_PERIODS} periods → `stalled` (the status
     *  line's amber, spec §views) and one warning per run. Re-evaluated at the
     *  telemetry throttle, whose `perf` patch republishes it; the next OK push
     *  clears it at once. */
    function watchNoOk(): void {
        if (scanActive && splitRun?.active) {
            const host = hostNowNs();
            const missing = SIDES.filter(side => {
                const lane = splitRun!.lanes[side];
                if (!lane)
                    return false;
                const since = splitLastOk[side] && splitLastOk[side]! > lane.startedAt ? splitLastOk[side]! : lane.startedAt;
                return host - since > BigInt(NO_OK_PERIODS * lane.built.spec.periodUs) * 1000n;
            });
            stalled = missing.length > 0;
            if (stalled && !warnedNoOk) {
                warnedNoOk = true;
                report("mirror-link", `no fovea exposure confirmed for ${NO_OK_PERIODS} periods on ${missing.join(" and ")} — check trigger/strobe cabling (a missed strobe keeps the capture engine busy past the next trigger when the gap after the window is under 5 ms)`, "warning");
            }
            return;
        }
    }

    /** Fold one eye's live brick counters into the run's (base + live), and
     *  take its matched-frame skew when it matched anything since last time. */
    function foldProbe(side: Side, p: FlipProbe): void {
        flipCounts.flipped[side] = flipBase.flipped[side] + p.flipped;
        flipCounts.unmatched[side] = flipBase.unmatched[side] + p.unmatched;
        const prev = lastProbe[side] ?? { frames: 0, unmatched: 0 };
        const matched = p.frames - p.unmatched - (prev.frames - prev.unmatched);
        if (matched > 0 && Number.isFinite(p.matchedSkewNs))
            flipSkewUs[side] = p.matchedSkewNs / 1000;
        lastProbe[side] = { frames: p.frames, unmatched: p.unmatched };
    }

    /** Read the flip bricks' counters and judge the unmatched share over the
     *  last two periods (spec §triangle-flip). */
    function probeFlips(tick: number): void {
        if (!flips.L && !flips.R)
            return;
        for (const side of SIDES) {
            const p = flips[side]?.probe();
            if (p)
                foldProbe(side, p);
        }
        const sample = {
            at: tick,
            flipped: flipCounts.flipped.L + flipCounts.flipped.R,
            unmatched: flipCounts.unmatched.L + flipCounts.unmatched.R,
        };
        flipWindow.push(sample);
        const span = Math.max(FLIP_WINDOW_MIN_MS, (2 * Math.max(splitRun?.lanes.L?.built.spec.periodUs ?? 0, splitRun?.lanes.R?.built.spec.periodUs ?? 0)) / 1000);
        // Keep the NEWEST sample at least `span` old as the window base.
        while (flipWindow.length > 2 && tick - flipWindow[1]!.at >= span)
            flipWindow.shift();
        const base = flipWindow[0]!;
        if (warnedUnmatched || tick - base.at < span)
            return;
        const dU = sample.unmatched - base.unmatched;
        const dF = sample.flipped - base.flipped;
        if (dU + dF < FLIP_WINDOW_MIN_FRAMES ||
            dU <= UNMATCHED_WARN_FRACTION * (dU + dF))
            return;
        warnedUnmatched = true;
        report("mirror-link", `falling-sweep frames arriving before their marker push — they are shown unflipped ` +
            `(${dU} of ${dU + dF} unmatched over the last ${(span / 1000).toFixed(1)} s)`, "warning");
    }

    // -- scan-specific preview and decoder pipes ----------------------------
    const rasterPipes: Partial<Record<Side, Brick>> = {};
    const alternatingPipes: Partial<Record<Side, Brick>> = {};
    let previewPipeRevision = 0;
    const flips: Partial<Record<Side, FlipHandle>> = {};

    let flipToleranceNs = 0n;

    /** The flip source's pipe spec: the broker's own record of the advertised
     *  source pipe `id` (connected just long enough to read it), else the
     *  spec the convert pipe is advertised with (`cameraPipeSpec` — the
     *  rectify pipe has the same shape). */
    function sourcePipeSpec(id: string, cam: CameraLease["camera"]): PipeSpec {
        try {
            const { handle, release } = leasePipe(broker, id);
            try {
                if (handle?.spec)
                    return { ...handle.spec, id };
            }
            finally {
                release();
            }
        }
        catch {
            // not connectable from here — fall back to the advertised shape
        }
        return cameraPipeSpec(cam);
    }

    /** Move views and decoders off scan-specific pipes before retiring the
     *  bricks and folding in the triangle counters. Camera restoration must
     *  still run if any part of pipe cleanup fails. */
    function retireScanPipes(): void {
        for (const side of SIDES) stopPhase(side);
        if (!SIDES.some(side => flips[side] || alternatingPipes[side] || rasterPipes[side]))
            return;
        const failures: string[] = [];
        const step = (what: string, fn: () => void): void => {
            try {
                fn();
            }
            catch (e) {
                failures.push(`${what}: ${errorLine(e)}`);
            }
        };
        step("views", () => s.setState("flipPipes", { L: null, R: null }));
        const hadRing = ringNode !== null;
        if (hadRing)
            step("ring reader", disposeRingNode);
        for (const side of SIDES) {
            const raster = rasterPipes[side];
            delete rasterPipes[side];
            if (raster) step(`${side} raster retire`, () => raster.retire());
            const alternating = alternatingPipes[side];
            delete alternatingPipes[side];
            if (alternating) step(`${side} alternating retire`, () => alternating.retire());
            const h = flips[side];
            delete flips[side];
            if (!h)
                continue;
            step(`${side} probe`, () => {
                const p = h.probe();
                if (p)
                    foldProbe(side, p);
            });
            flipBase.flipped[side] = flipCounts.flipped[side];
            flipBase.unmatched[side] = flipCounts.unmatched[side];
            delete lastProbe[side];
            step(`${side} retire`, () => h.retire());
        }
        // Teardown (`scanAllowed` already false) disposes the reader next anyway.
        if (hadRing && scanAllowed)
            step("ring reader", buildRingNode);
        if (failures.length)
            report("mirror-link", `flip pipe retire incomplete: ${failures.join("; ")}`, "warning");
    }

    // -- camera programming (spec §exposure-windows) -------------------------
    /** Pre-scan timing per eye, captured once at start and restored verbatim on
     *  stop / idle — the per-camera config docs are never touched. */
    const snapshots: Partial<Record<Side, TimingSnapshot>> = {};

    /** Eyes whose trigger mode was (or may have been partly) programmed. */
    const triggerArmed: Partial<Record<Side, true>> = {};

    /** Each fovea's maximum frame rate and readout time UNDER the triggered
     *  timing — read in the same reconfigure, right after it is applied (the
     *  pre-scan exposure caps the rate otherwise); the trigger rate and
     *  readout checks (spec §exposure-windows). */
    const limits: Record<Side, TimingLimits> = {
        L: UNKNOWN_LIMITS,
        R: UNKNOWN_LIMITS,
    };

    /** Probe the rate ceiling at the configured ROI/pixel format with the
     *  shortest exposure, then restore preview timing in the same operation. */
    async function probeScanMaxRate(side: Side, lease: CameraLease): Promise<number | null> {
      let maxRate: number | null = null;
      try {
        await lease.reconfigure(() => {
          const cam = lease.camera;
          const readMax = () => {
            try {
              const max = cam.frame_rate_range.max;
              return Number.isFinite(max) && max > 0 ? max : null;
            } catch {
              return null;
            }
          };
          maxRate = readMax();
          const exposure = cam.exposure;
          const minimum = cam.exposure_range.min;
          if (!(minimum > 0 && exposure > minimum)) return;
          const auto = cam.exposure_auto;
          const failures: string[] = [];
          const restore = (name: string, write: () => void) => {
            try { write(); }
            catch (e) { failures.push(`${name}: ${errorLine(e)}`); }
          };
          try {
            if (auto !== "Off") cam.exposure_auto = "Off";
            try {
              cam.exposure = minimum;
              maxRate = readMax() ?? maxRate;
            } finally {
              restore("exposure", () => { cam.exposure = exposure; });
            }
          } finally {
            if (auto !== "Off") restore("exposure_auto", () => { cam.exposure_auto = auto; });
            if (failures.length)
              report("mirror-link", `${side} frame rate probe restore incomplete: ${failures.join(", ")}`, "warning");
          }
        });
      } catch {
        // Some cameras lock the timing nodes during acquisition. Use the
        // reported bounds when available, leaving timing diagnostics to armEye.
      }
      return maxRate;
    }

    /** Snapshot (once) → trigger mode on (once) → triggered timing, on the
     *  lease's safe reconfigure path. */
    async function armEye(side: Side, lease: CameraLease, pulseUs: number, preferTriggerWidth: boolean): Promise<TriggeredTiming> {
        // Reads only — before the trigger write resets TriggerActivation.
        if (!snapshots[side])
            snapshots[side] = snapshotTiming(lease.camera);
        if (!triggerArmed[side]) {
            triggerArmed[side] = true; // before the await: a partial write still needs the disable
            const r = await enableHardwareTrigger(lease);
            if (r.lineInverter)
                report("mirror-link", `${side} strobe LineInverter not written: ${r.lineInverter}`, "warning");
        }
        const box: {
            v?: TriggeredTiming;
        } = {};
        await lease.reconfigure(() => {
            box.v = applyTriggeredTiming(lease.camera, {
                pulseUs,
                preferTriggerWidth,
            });
            limits[side] = readTimingLimits(lease.camera);
        });
        return box.v!;
    }

    // Blackfly S rejects TriggerMode=Off while ExposureMode is TriggerWidth.
    async function disarmCameras(t: CalibratedTriple): Promise<void> {
        const failures: string[] = [];
        for (const side of SIDES) {
            const lease = t.leases[side];
            const snap = snapshots[side];
            if (snap) {
                try {
                    await lease.reconfigure(() => {
                        for (const f of restoreTiming(lease.camera, snap))
                            failures.push(`${side} ${f}`);
                    });
                }
                catch (e) {
                    failures.push(`${side} restore: ${errorLine(e)}`);
                }
                delete snapshots[side];
            }
            if (triggerArmed[side]) {
                try {
                    await disableHardwareTrigger(lease);
                }
                catch (e) {
                    failures.push(`${side} trigger off: ${errorLine(e)}`);
                }
                delete triggerArmed[side];
            }
        }
        limits.L = limits.R = UNKNOWN_LIMITS;
        publishAppliedWindows();
        if (failures.length)
            report("mirror-link", `camera timing restore incomplete: ${failures.join("; ")}`, "warning");
    }

    function publishScanTelemetry(): void {
        if (splitRun?.active && splitRun.lanes.L && splitRun.lanes.R)
            publishSplitReadouts({ L: splitRun.lanes.L.built, R: splitRun.lanes.R.built });
    }

    // Independent lanes keep their own built spec and marker identity throughout a run.
    let splitRun: IndependentScanRun | null = null;
    let scanRunRevision = 0;
    let nextAppliedRevision = 0;
    type AppliedScanRecord = {
        built: EyeScanBuild;
        revision: number;
        run_id: number;
        trajectory_id: number | null;
        started_at_ns: string | null;
        confirmed_at_ns: string;
        profile: ScanProfile;
        compilation: EyeScanBuild['compilation'];
        aiming_context: object | null;
        timing: TriggeredTiming | null;
    };
    const appliedScans: Partial<Record<Side, AppliedScanRecord>> = {};
    const lastControllerOutcomes: Partial<Record<Side, { built: EyeScanBuild; value: {
        trajectory_id: number; marker: number | null; cycle: number; frame_id: number;
        trigger_ns: string; exposure_ns: string; status: string; sweep?: "rise" | "fall";
    } }>> = {};

    const phaseWorkers: Partial<Record<Side, { lane: EyeScanLane; dispose(): void }>> = {};
    const phaseFeedback: typeof mirrorLink.telemetry.snake_feedback = { L: null, R: null };
    function stopPhase(side: Side) {
        const worker = phaseWorkers[side];
        delete phaseWorkers[side];
        worker?.dispose();
        if (phaseFeedback[side]) {
            phaseFeedback[side] = null;
            s.telemetry({ snake_feedback: { ...phaseFeedback } });
        }
    }

    function syncPhaseWorkers() {
        for (const side of SIDES) {
            const lane = splitRun?.lanes[side];
            if (!triple || !lane || !s.state.snake_lock[side] || lane.built.profile.scan_mode !== "zigzag") {
                stopPhase(side);
                continue;
            }
            if (phaseWorkers[side]?.lane === lane) continue;
            stopPhase(side);
            const { built, trim: timing } = lane;
            const plan = phaseSamplingPlan(built, motionLimits.maxSlewVoltsPerMs);
            const loop = new OpticalLock(built.profile.zigzag_row_duration_us);
            function publish(status: string, cost: number | null = null) {
                phaseFeedback[side] = { status, cost, cycle: timing.cycle, offsetUs: timing.ns / 1000, driftUs: loop.driftNs / 1000 };
                s.telemetry({ snake_feedback: { ...phaseFeedback } });
            }
            if (!plan || !lane.trajectory.trim) {
                publish("Check timing");
                continue;
            }
            const source = plan.params.stacked ? rasterPipes[side]?.pipeId : nodeId.convert(triple.leases[side].camera.serial);
            if (!source) { publish("Unavailable"); continue; }
            let attached: PipeLease | undefined;
            try {
                const lease = leasePipe(broker, source);
                attached = lease;
                const pipe = visionPipeInput(side, lease.handle);
                // A lock can be toggled off and back on without changing
                // the lane. Ignore queued observations from the old detector.
                const current = () => phaseWorkers[side]?.dispose === dispose;
                function dispose() {
                    try { worker.terminate(); } finally { lease.release(); }
                }
                const worker = createVisionWorker({ pipes: [pipe], params: plan.params, meterName: "snake-phase/" + side }, result => {
                    const observation = lastControllerOutcomes[side];
                    if (!current() || observation?.built !== built || observation.value.status !== "OK" ||
                        !plan.accepts(observation.value.marker)) return;
                    const cycle = observation.value.cycle;
                    const cost = typeof result.values.cost === "number" ? result.values.cost : null;
                    void queueScanOp(async () => {
                        if (!scanActive || !current() || splitRun?.lanes[side] !== lane || !s.state.snake_lock[side]) return;
                        try {
                            if (await applyPhaseSample(lane, loop, cycle, cost) && current()) publish(loop.state, cost);
                        } catch (e) {
                            if (!current()) return;
                            stopPhase(side);
                            publish("Trim refused");
                            report("mirror-link", side + " optical lock stopped: " + errorLine(e), "warning");
                        }
                    });
                });
                phaseWorkers[side] = { lane, dispose };
                publish("Searching");
            } catch (e) {
                if (phaseWorkers[side]) stopPhase(side);
                else attached?.release();
                publish("Unavailable");
                report("mirror-link", side + " phase detector: " + errorLine(e), "warning");
            }
        }
    }

    const splitLastOk: Partial<Record<Side, bigint>> = {};

    const splitTiming: Partial<Record<Side, TriggeredTiming>> = {};

    let splitReadouts: {
        L: ScanTelemetry | null;
        R: ScanTelemetry | null;
    } = { L: null, R: null };

    /** Called only after START succeeds; telemetry refreshes cannot commit uploads. */
    function recordAppliedScanBuilds(builds: Record<Side, EyeScanBuild>): void {
        for (const side of SIDES) {
            const b = builds[side], lane = splitRun?.lanes[side];
            const trajectoryId = lane?.trajectory.id ?? null, start = lane?.startedAt.toString() ?? null;
            const old = appliedScans[side];
            if (!old || old.built !== b || old.run_id !== scanRunRevision || old.trajectory_id !== trajectoryId || old.started_at_ns !== start) {
                appliedScans[side] = { built: b, revision: ++nextAppliedRevision, run_id: scanRunRevision,
                    trajectory_id: trajectoryId, started_at_ns: start, confirmed_at_ns: hostNowNs().toString(),
                    profile: structuredClone(b.profile), compilation: structuredClone(b.compilation),
                    timing: structuredClone(splitTiming[side] ?? null),
                    aiming_context: structuredClone(compiledContexts.get(b) ?? null) };
            }
        }
    }

    function publishSplitReadouts(builds: Record<Side, EyeScanBuild>): void {
        builds = { L: appliedScans.L?.built ?? builds.L, R: appliedScans.R?.built ?? builds.R };
        const readout = (side: Side): ScanTelemetry => {
            const b = builds[side], timing = splitTiming[side]!;
            const p = b.profile, markers = b.spec.markers ?? [];
            const reasons: string[] = [];
            if (timing.exposure_mode === "Timed") {
                if (exposureMismatch(timing.exposure_us, b.raw[0]?.pulseUs ?? 0))
                    reasons.push(MISMATCH.timedClamp);
                if (b.raw.some(m => exposureMismatch(m.pulseUs, b.raw[0]?.pulseUs ?? 0)))
                    reasons.push(MISMATCH.timedUnequal);
                if (b.overrun)
                    reasons.push(MISMATCH.timedOverrun);
            }
            if (markers.length * 1e6 / b.spec.periodUs > limits[side].frame_rate_max)
                reasons.push(MISMATCH.rate);
            const readout = readoutSpacingUs(limits[side]);
            if (readout > 0 && minExposureEndSpacingUs(b.spec.periodUs, markers) < readout * (1 - Number.EPSILON))
                reasons.push(MISMATCH.readout);
            if (!p.scan_fourier && p.scan_mode === "triangle" && eyeFlipTolerance(b).tooClose)
                reasons.push(MISMATCH.flip);
            if (clockLapsed)
                reasons.push(MISMATCH.clockLapsed);
            return {
                mode: p.scan_mode, hz: scanDefinition(p).hz,
                amp_deg: p.scan_mode === "zigzag" && !p.scan_fourier ? p.zigzag_amp_x : p.scan_amp,
                period_us: b.spec.periodUs,
                ...(p.scan_mode === "zigzag" && !p.scan_fourier ? { zigzag: zigzagMetadata(p) } : {}),
                compilation: b.compilation,
                windows: markers.map((m, i) => ({ t_offset_us: m.tOffsetUs, pulse_us: m.pulseUs, ...(b.raw[i]?.sweep ? { sweep: b.raw[i]!.sweep } : {}) })),
                exposure_mode: timing.exposure_mode,
                exposure_us: { L: side === "L" ? timing.exposure_us : 0, R: side === "R" ? timing.exposure_us : 0 },
                frame_rate: { L: side === "L" ? timing.frame_rate : 0, R: side === "R" ? timing.frame_rate : 0 },
                mismatch: reasons.length > 0, mismatch_reason: reasons.length ? reasons.join("; ") : null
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
        publishScanScope(builds);
        pushRingEnabled();
        if (activeScan.mismatch && !warnedMismatch) {
            warnedMismatch = true;
            report("mirror-link", `the cameras cannot take the exposure windows as asked: ${activeScan.mismatch_reason}`, "warning");
        }
        if (!activeScan.mismatch)
            warnedMismatch = false;
    }

    const eyeFlipRules: Partial<Record<Side, number>> = {};

    function buildSplitScanPipes(builds: Record<Side, EyeScanBuild>, restarted: readonly Side[]): void {
        if (!triple)
            return;
        const changedSides:Side[]=[];
        try {
            for (const side of SIDES) {
                const b = builds[side], rule = eyeFlipTolerance(b), want = !b.profile.scan_fourier && b.profile.scan_mode === "triangle";
                const wantAlternating = !b.profile.scan_fourier && b.profile.scan_mode === "sawtooth" && b.profile.alternating;
                const previous = alternatingPipes[side];
                if (previous && (!wantAlternating || restarted.includes(side))) {
                    if (decoderNodes[side]?.pipeId === previous.pipeId) disposeDecoderEye(side);
                    delete alternatingPipes[side];
                    previous.retire();
                    changedSides.push(side);
                }
                if (wantAlternating && alternatingSeam && !alternatingPipes[side]) {
                    if (decoderNodes[side]?.kind === "pixels") disposeDecoderEye(side);
                    const camera = triple.leases[side].camera;
                    const source = foveaSource(triple, side);
                    const pipeId = `${nodeId.convert(camera.serial)}/alternating/${++previewPipeRevision}`;
                    alternatingPipes[side] = createAlternatingPipe(alternatingSeam, source,
                        sourcePipeSpec(source, camera), pipeId, BigInt(b.spec.periodUs) * 1000n);
                    changedSides.push(side);
                }
                const raster = !b.profile.scan_fourier && b.profile.scan_mode === "zigzag" &&
                    (b.raw.length > 1 || b.profile.zigzag_ambient);
                const stack = rasterPipes[side];
                if (stack && (!raster || restarted.includes(side))) {
                    delete rasterPipes[side];
                    stack.retire();
                    changedSides.push(side);
                }
                if (raster && rasterStackSeam && !rasterPipes[side]) {
                    const camera = triple.leases[side].camera;
                    const source = foveaSource(triple, side);
                    const id = `${nodeId.convert(camera.serial)}/raster-stack/${++previewPipeRevision}`;
                    const intervalsNs = b.raw.map((m, i) =>
                        BigInt((b.raw[i + 1]?.tOffsetUs ?? b.spec.periodUs) - m.tOffsetUs) * 1000n);
                    rasterPipes[side] = createRasterStackPipe(rasterStackSeam, source, sourcePipeSpec(source, camera), id, {
                        intervalsNs, pulseWidthsUs: b.spec.markers!.map(m => m.pulseUs), ambient: b.profile.zigzag_ambient,
                    });
                    changedSides.push(side);
                }
                if (flips[side] && (!want || flipRebuildNeeded(eyeFlipRules[side] ?? 0, rule))) {
                    if(decoderNodes[side])disposeDecoderEye(side);
                    const h = flips[side]!;
                    const probe = h.probe();
                    if (probe)
                        foldProbe(side, probe);
                    flipBase.flipped[side] = flipCounts.flipped[side];
                    flipBase.unmatched[side] = flipCounts.unmatched[side];
                    delete flips[side];
                    h.retire();
                    delete lastProbe[side];
                    changedSides.push(side);
                }
                if (want && flipSeam && !flips[side]) {
                    const source = foveaSource(triple, side), toleranceNs = BigInt(Math.max(0, Math.round(rule.toleranceUs * 1000)));
                    flips[side] = createFlipPipe(flipSeam, source, sourcePipeSpec(source, triple.leases[side].camera), nodeId.flip(triple.leases[side].camera.serial), { toleranceNs, anchorFrom: trajectoryNodeId() });
                    eyeFlipRules[side] = rule.toleranceUs;
                    changedSides.push(side);
                }
            }
        }
        catch (e) {
            retireScanPipes();
            throw e;
        }
        flipToleranceNs = BigInt(Math.round(Math.max(...SIDES.map(side => flips[side] ? eyeFlipRules[side] ?? 0 : 0)) * 1000));
        if (changedSides.length) {
            s.setState("flipPipes", {
                L: rasterPipes.L?.pipeId ?? alternatingPipes.L?.pipeId ?? flips.L?.pipeId ?? null,
                R: rasterPipes.R?.pipeId ?? alternatingPipes.R?.pipeId ?? flips.R?.pipeId ?? null,
            });
            if (scanAllowed && decoderEnabled()) {
                for (const side of new Set(changedSides)) {
                    const node = decoderNodes[side];
                    if (node && node.pipeId !== decoderSource(triple, side, node.kind)) disposeDecoderEye(side);
                }
                buildRingNode();
            }
        }
    }

    function validateRasterTiming(side: Side, built: EyeScanBuild, timing: TriggeredTiming) {
        const timed = timing.exposure_mode === "Timed";
        const hz = rasterMaxHz(scanMaxRates?.[side], timed ? null : timing.frame_rate);
        const warning = zigzagCadenceWarning(built.profile, hz, timed);
        if (warning) throw new Error(`${side} Snake camera readout. ${warning}`);
        const activeUs = built.raw[0]!.pulseUs;
        if (timing.exposure_mode === "Timed") {
            const exposureUs = timing.exposure_us;
            if (!Number.isFinite(exposureUs) || exposureMismatch(exposureUs, activeUs) || exposureUs > activeUs)
                throw new Error(`${side} camera's Timed exposure (${exposureUs} µs) cannot cover the requested Snake window (${activeUs} µs)`);
        }
        const { periodUs, markers = [] } = built.spec;
        const minGap = minExposureEndSpacingUs(periodUs, markers);
        const readout = readoutSpacingUs(limits[side]);
        if (minGap < readout || markers.length * 1e6 / periodUs > limits[side].frame_rate_max)
            throw new Error(`${side} Snake batch cadence exceeds camera readout. Increase rows per batch or row duration, or choose evenly sized batches.`);
    }

    async function startSplitScanNow(): Promise<boolean> {
        const t = triple, c = activeController();
        if (!scanAllowed || !t) {
            publishScanBlocked("no camera triple leased", "refused");
            return false;
        }
        if (!c) {
            publishScanBlocked("no controller connected", "refused");
            return false;
        }
        if (!c.clockCalibrated) {
            publishScanBlocked("controller clock not calibrated yet", "refused");
            return false;
        }
        updateControlDelay(t);
        const cancelled = () => !scanAllowed || triple !== t || stopsPending > 0;
        resetRunStats();
        clockLapsed = false;
        delete splitLastOk.L;
        delete splitLastOk.R;
        scanRunRevision++;
        const run = new IndependentScanRun({
            now: hostNowNs,
            build(side) {
                return compiledEyeScan(side);
            },
            async arm(side, pulse) { splitTiming[side] = await armEye(side, t.leases[side], pulse, true); },
            async restore() {
                try {
                    retireScanPipes();
                }
                finally {
                    await disarmCameras(t);
                    delete splitTiming.L;
                    delete splitTiming.R;
                }
            },
            async drain(_side, built) {
                const us = trajectoryGraceUs(built.spec);
                if (us > 0)
                    await new Promise<void>(resolve => setTimeout(resolve, us / 1000));
            },
            async beforeStart(builds, changed) {
                for (const side of changed) {
                    stopPhase(side);
                    delete lastControllerOutcomes[side];
                    const built = builds[side], timing = splitTiming[side];
                    if (built.profile.scan_fourier || !timing) continue;
                    if (built.profile.scan_mode === "ellipse" && timing.exposure_mode === "Timed" && Math.round(timing.exposure_us) !== built.raw[0]?.pulseUs)
                        throw new Error(`${side} camera cannot expose one full Ring revolution (${built.raw[0]?.pulseUs} µs) at this frequency`);
                    if (built.profile.scan_mode === "zigzag") validateRasterTiming(side, built, timing);
                }
                buildSplitScanPipes(builds, changed);
                for (const side of changed) {
                    await applyEyeGain(side, builds[side].profile.scan_mode);
                }
            },
            changed(builds) { recordAppliedScanBuilds(builds); publishSplitReadouts(builds); syncPhaseWorkers(); },
            async open(side, built) { return controllerNode().openTrajectory(built.spec, { name: `mirror-link-${side}` }); },
            frame(side, built, f) {
                lastControllerOutcomes[side] = { built, value: { trajectory_id: f.trajectoryId,
                    marker: f.marker, cycle: f.cycle, frame_id: f.frameId, trigger_ns: f.tTrigger.toString(),
                    exposure_ns: f.tExposure.toString(), status: f.status,
                    ...(f.marker !== null && built.raw[f.marker]?.sweep ? { sweep: built.raw[f.marker]!.sweep } : {}) } };
                if (f.status === "OK") {
                    pushes.ok++;
                    splitLastOk[side] = hostNowNs();
                    const m = f.marker !== null ? built.spec.markers?.[f.marker] : undefined;
                    splitRun?.rebaseClock(activeController()?.clockOffsetNs ?? 0n);
                    const lane = splitRun?.lanes[side];
                    const shift = lane ? trimAtCycle(lane, f.cycle) : 0;
                    if (m && lane)
                        latenessUs = Number(f.tTrigger - expectedTriggerNs(lane.startedAt + BigInt(shift), f.cycle, built.spec.periodUs, m.tOffsetUs)) / 1000;
                    if (stalled) {
                        stalled = false;
                        publishPerf();
                    }
                    if (m && f.marker !== null)
                        flips[side]?.pushAnchor({ tStart: f.tExposure, tEnd: f.tExposure + BigInt(m.pulseUs) * 1000n, flip: built.flips[f.marker] ?? false });
                }
                else if (f.status === "BUSY")
                    pushes.busy++;
                else if (f.status === "STROBE_TIMEOUT")
                    pushes.timeout++;
                else
                    pushes.other++;
            },
            ended(side, state) {
                void queueScanOp(async () => {
                    if (splitRun === run)
                        await abortScanNow(`${side} scan ended: ${state === "detached" ? "controller disconnected" : state}`);
                });
            },
        });
        splitRun = run;
        run.rebaseClock(c.clockOffsetNs ?? 0n);
        try {
            await run.start(cancelled);
            await run.update(cancelled);
            if (cancelled())
                throw new Error("scan cancelled");
            scanActive = true;
            scheduleReplace();
            publishScanBlocked(null);
            pushRingEnabled();
            publishPerf();
            return true;
        }
        catch (e) {
            splitRun = null;
            scanActive = false;
            try {
                await run.stop();
            }
            finally {
                activeScan = null;
                s.telemetry({ scan: null, scan_eyes: { L: null, R: null } });
                await applyProfileGainNow("preview");
                if (!cancelled())
                    publishScanBlocked(`trajectory start failed: ${errorLine(e)}`, "refused");
            }
            return false;
        }
    }

    async function startScanNow(): Promise<boolean> { if (scanActive)
        return true; return startSplitScanNow(); }

    async function stopScanNow(): Promise<void> {
        const run = splitRun;
        splitRun = null;
        scanActive = false;
        cancelReplace();
        try {
            if (run)
                await run.stop();
        }
        finally {
            activeScan = null;
            delete appliedScans.L; delete appliedScans.R;
            delete lastControllerOutcomes.L; delete lastControllerOutcomes.R;
            splitReadouts = { L: null, R: null };
            s.telemetry({ scan: null, scan_eyes: splitReadouts });
            publishScanScope();
            for (const [what, fn] of [["ring enable", pushRingEnabled], ["ring readout reset", resetRingTelemetry]] as const)
                try {
                    fn();
                }
                catch (e) {
                    report("mirror-link", `scan stop: ${what} failed: ${errorLine(e)}`, "warning");
                }
            try {
                await applyProfileGainNow("preview");
            }
            finally {
                publishPerf();
            }
        }
    }

    async function abortScanNow(reason: string): Promise<void> {
        if (!scanActive)
            return;
        await stopScanNow();
        publishScanBlocked(reason, "stopped");
        report("mirror-link", reason, "warning");
    }

    async function restartScanNow(): Promise<void> {
        const t = triple;
        if (!scanActive || !t || !splitRun)
            return;
        if (!activeController()?.clockCalibrated)
            return abortScanNow("controller clock calibration lapsed — press Start once it recovers");
        splitRun.rebaseClock(activeController()?.clockOffsetNs ?? 0n);
        try {
            await splitRun.update(() => !scanAllowed || triple !== t || stopsPending > 0);
        }
        catch (e) {
            await abortScanNow(`scan update failed: ${errorLine(e)}`);
        }
    }

    // Coalesce live geometry changes at 10 Hz. Each changed lane restarts
    // against the original reference; an unchanged lane keeps running.
    let replaceTimer: ReturnType<typeof setTimeout> | null = null;

    let replaceQueued = false;

    let lastReplaceAt = -Infinity;

    function scheduleReplace(): void {
        if (!scanActive || replaceTimer || replaceQueued)
            return;
        const wait = Math.max(0, lastReplaceAt + REPLACE_INTERVAL_MS - now());
        replaceTimer = setTimeout(() => {
            replaceTimer = null;
            replaceQueued = true;
            lastReplaceAt = now();
            void queueScanOp(async () => {
                replaceQueued = false;
                await restartScanNow();
            });
        }, wait);
    }

    function cancelReplace(): void { if (replaceTimer)
        clearTimeout(replaceTimer); replaceTimer = null; replaceQueued = false; }



    // --- gain profiles -----------------------------------------------------
    let gainAllowed = false;
    function safeGain<T>(readGain: () => T, fallback: T): T {
      try { return readGain(); } catch { return fallback; }
    }

    const gainSnapshots: Partial<Record<Side, GainSnapshot>> = {};
    let gainRange = { min: 0, max: 0 };
    const eyeGainRanges = { L: { min: 0, max: 0 }, R: { min: 0, max: 0 } };
    const cameraIntrinsics: Record<Side, unknown> = { L: null, R: null };
    let preferencesLoaded = false;
    let amplitudeManual = false;
    let zigzagAmplitudeManual: ZigzagAmplitudeManual = {
      L: { zigzag_amp_x: false, zigzag_amp_y: false },
      R: { zigzag_amp_x: false, zigzag_amp_y: false },
    };
    let linkedZigzagDefaults = mirrorLink.telemetry.scan_zigzag_amp_default;
    let eyeZigzagDefaults = mirrorLink.telemetry.scan_zigzag_amp_default_eyes;

    function withZigzagDefaults(profiles: Record<Side, ScanProfile>, linked: boolean): Record<Side, ScanProfile> {
      const next = { L: { ...profiles.L }, R: { ...profiles.R } };
      for (const side of SIDES) {
        const defaults = linked ? linkedZigzagDefaults : eyeZigzagDefaults[side];
        for (const [axis, key] of ZIGZAG_AMPLITUDE_KEYS.entries())
          if (!zigzagAmplitudeManual[side][key]) next[side][key] = defaults[axis];
      }
      return next;
    }

    const readZigzagAmplitudes = (profiles: Record<Side, ScanProfile>) => ({
      L: { zigzag_amp_x: profiles.L.zigzag_amp_x, zigzag_amp_y: profiles.L.zigzag_amp_y },
      R: { zigzag_amp_x: profiles.R.zigzag_amp_x, zigzag_amp_y: profiles.R.zigzag_amp_y },
    });
    let profileZigzagAmplitudes = readZigzagAmplitudes(s.state.scan_profiles);
    const readZigzagTiming = (profiles: Record<Side, ScanProfile>) => {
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
      persistPreferences();
    }

    let profileAmplitudes = { L: s.state.scan_profiles.L.scan_amp, R: s.state.scan_profiles.R.scan_amp };
    const preferenceEdits = new Set<string>();
    let ratesBeforeAttachClamp: Partial<Record<Side, {
      hz: number;
      periodUs?: number;
      appliedHz: number;
      appliedPeriodUs?: number;
    }>> = {};

    function acceptScanProfiles(requested: Record<Side, ScanProfile>): boolean {
      const rates = scanMaxRates;
      const limit = (side: Side) => rates
        ? clampScanProfileHz(requested[side], scanMaxHz(rates, s.state.scan_synced, side))
        : requested[side];
      const L = limit("L"), R = limit("R");
      const profiles = L === requested.L && R === requested.R ? requested : { L, R };
      const previous = s.state.scan_profiles;
      if (profiles === previous) return false;
      for (const side of SIDES) {
        const rate = ratesBeforeAttachClamp[side];
        if (rate && (requested[side].scan_hz !== rate.appliedHz ||
            requested[side].scan_fourier?.periodUs !== rate.appliedPeriodUs))
          delete ratesBeforeAttachClamp[side];
      }
      profileZigzagAmplitudes = readZigzagAmplitudes(profiles);
      previousZigzagTiming = readZigzagTiming(profiles);
      s.setState("scan_profiles", profiles);
      for (const key of SCAN_PROFILE_KEYS) {
        if (JSON.stringify(L[key]) !== JSON.stringify(s.state[key])) s.setState(key, L[key] as never);
      }
      return true;
    }

    function reconcileScanProfiles(): boolean {
      const profiles = s.state.scan_profiles;
      const left = normalizeScanProfile(s.state, profiles.L);
      if (JSON.stringify(left) === JSON.stringify(profiles.L)) return acceptScanProfiles(profiles);
      return acceptScanProfiles(s.state.scan_synced ? splitScanProfiles(left) : { ...profiles, L: left });
    }

    function syncScanProfiles(linked: boolean, source: Side): void {
      ratesBeforeAttachClamp = {};
      if (linked) {
        zigzagAmplitudeManual = { L: { ...zigzagAmplitudeManual[source] }, R: { ...zigzagAmplitudeManual[source] } };
        const profile = normalizeScanProfile(s.state.scan_profiles[source], scanProfileFromState(s.state));
        acceptScanProfiles(withZigzagDefaults(splitScanProfiles(profile), true));
      } else acceptScanProfiles(withZigzagDefaults(s.state.scan_profiles, false));
      persistPreferences();
      publishScanGeometry();
    }

    function persistPreferences(key?: string): void {
      if (key) preferenceEdits.add(key);
      const profiles = scanProfilesForPreferences();
      const prefs = {
        auto_vergence_timeout_s: s.state.auto_vergence_timeout_s,
        checker_capture: structuredClone(s.state.checker_capture),
        linear_algorithms: {
          L: s.state.decoder_eyes.L.algorithm ?? "adaptive",
          R: s.state.decoder_eyes.R.algorithm ?? "adaptive",
        },
        ...Object.fromEntries(SCAN_PROFILE_KEYS.filter(k => k !== "scan_amp").map(k=>[k,s.state[k]])),
        scan_synced: s.state.scan_synced,
        scan_profiles: structuredClone(profiles),
        scan_hz: profiles.L.scan_hz,
        zigzag_period_us: profiles.L.zigzag_period_us,
        scan_fourier: profiles.L.scan_fourier ?? null,
        scan_exposure_delay_us: s.state.scan_exposure_delay_us,
        scan_mode: scanMode(),
        scan_invert: s.state.scan_invert,
        output_invert: s.state.output_invert,
        display_synced: s.state.display_synced,
        display_profiles: structuredClone(s.state.display_profiles),
        preview_gain: s.state.preview_gain,
        scan_gains: { ...s.state.scan_gains },
        rectify: s.state.rectify,
        scan_amp_manual: amplitudeManual,
        zigzag_amp_manual: structuredClone(zigzagAmplitudeManual),
        ...(amplitudeManual ? { scan_amp: s.state.scan_amp } : {}),
      };
      const patch =
        key && key in prefs
          ? { [key]: prefs[key as keyof typeof prefs],
            ...(key === "display_profiles" ? {
              preview_gain: prefs.preview_gain, scan_gains: prefs.scan_gains,
              output_invert: prefs.output_invert, rectify: prefs.rectify,
            } : {}),
            ...(["scan_amp", "scan_profiles"].includes(key) ? { scan_amp_manual: amplitudeManual,
              ...(amplitudeManual ? { scan_amp: s.state.scan_amp } : {}) } : {}) }
          : prefs;
      void update(MIRROR_LINK_PREFERENCES, patch).catch((e) =>
        report(
          "mirror-link",
          `preferences could not be saved: ${errorLine(e)}`,
          "warning",
        ),
      );
    }

    function scanProfilesForPreferences(): Record<Side, ScanProfile> {
      const profiles = s.state.scan_profiles;
      const restoreRate = (side: Side): ScanProfile => {
        const saved = ratesBeforeAttachClamp[side];
        const profile = profiles[side];
        if (!saved) return profile;
        const shape = profile.scan_fourier;
        return {
          ...profile,
          scan_hz: saved.hz,
          scan_fourier: shape && saved.periodUs !== undefined ? { ...shape, periodUs: saved.periodUs } : shape,
        };
      };
      return { L: restoreRate("L"), R: restoreRate("R") };
    }

    async function loadPreferences(): Promise<void> {
      if (preferencesLoaded) return;
      const stored = await read(MIRROR_LINK_PREFERENCES, {}) as Record<string,unknown>;
      const saved = readPreferences({
        preview_gain: s.state.preview_gain,
        scan_gains: s.state.scan_gains,
        output_invert: s.state.output_invert,
        rectify: s.state.rectify,
        ...stored,
      });
      preferencesLoaded = true;
      for (const side of SIDES) {
        for (const key of ZIGZAG_AMPLITUDE_KEYS) {
          if (saved.zigzag_amp_manual?.[side][key]) zigzagAmplitudeManual[side][key] = true;
        }
      }
      for (const key of SCAN_PROFILE_KEYS) {
        if (!preferenceEdits.has(key) && saved[key] !== undefined && key !== "scan_amp")
          s.setState(key, saved[key] as never);
      }
      if (!preferenceEdits.has("scan_profiles") && stored.scan_profiles && saved.scan_profiles) {
        profileZigzagAmplitudes = readZigzagAmplitudes(saved.scan_profiles);
        previousZigzagTiming = readZigzagTiming(saved.scan_profiles);
        s.setState("scan_profiles", saved.scan_profiles);
      }
      if (!preferenceEdits.has("scan_synced") && "scan_synced" in stored && saved.scan_synced !== undefined)
        s.setState("scan_synced", saved.scan_synced);
      if (stored.scan_profiles && !preferenceEdits.has("scan_profiles")) {
        for(const key of SCAN_PROFILE_KEYS)s.setState(key,s.state.scan_profiles.L[key] as never);
        // Legacy canonical profiles carry amplitudes without a separate manual
        // flag. Preserve those explicit values when a newly resolved FoV arrives.
        if (saved.scan_amp_manual !== false) amplitudeManual = true;
      }
      if (
        !preferenceEdits.has("auto_vergence_timeout_s") &&
        saved.auto_vergence_timeout_s !== undefined
      )
        s.setState("auto_vergence_timeout_s", saved.auto_vergence_timeout_s);
      if (!preferenceEdits.has("scan_exposure_delay_us") && saved.scan_exposure_delay_us !== undefined)
        s.setState("scan_exposure_delay_us", saved.scan_exposure_delay_us);
      if (!stored.scan_profiles && saved.scan_amp_manual !== false && !preferenceEdits.has("scan_amp") && !preferenceEdits.has("scan_profiles") && validGain(saved.scan_amp)) {
        s.setState("scan_amp", saved.scan_amp);
        amplitudeMax = Math.max(amplitudeMax, saved.scan_amp);
        amplitudeManual = true;
      }
      if (!preferenceEdits.has("scan_mode") && saved.scan_mode)
        s.setState("scan_mode", saved.scan_mode);
      if (
        !preferenceEdits.has("scan_invert") &&
        saved.scan_invert !== undefined
      )
        s.setState("scan_invert", saved.scan_invert);
      if (!preferenceEdits.has("display_synced"))
        s.setState("display_synced", saved.display_synced!);
      if (!preferenceEdits.has("display_profiles"))
        setDisplayProfiles(saved.display_profiles!);
      // The signal algorithm persists independently of enabling a worker.
      if (!preferenceEdits.has("linear_algorithms") && saved.linear_algorithms) {
        const { L, R } = s.state.decoder_eyes;
        s.setState("decoder_eyes", {
          L: { ...L, algorithm: L.algorithm ?? saved.linear_algorithms.L },
          R: { ...R, algorithm: R.algorithm ?? saved.linear_algorithms.R },
        });
      }
      if (!preferenceEdits.has("checker_capture") && saved.checker_capture)
        s.setState("checker_capture", saved.checker_capture);
    }

    type GainContext = "preview" | ScanMode;
    const gainContext = (): GainContext => scanActive ? splitRun?.lanes.L?.built.profile.scan_mode ?? "preview" : "preview";
    const gainFor = (context: GainContext, side: Side): number | null => {
      const profile = s.state.display_profiles[side];
      return context === "preview" ? profile.preview_gain : profile.scan_gains[context];
    };

    function setDisplayProfiles(profiles: Record<Side, EyeDisplayProfile>): void {
      s.setState("display_profiles", profiles);
      const left = profiles.L;
      s.setState("preview_gain", left.preview_gain);
      s.setState("scan_gains", left.scan_gains);
      s.setState("output_invert", left.output_invert);
      s.setState("rectify", left.rectify);
    }

    function patchDisplay(side: Side, patch: EyeDisplayPatch, linked = s.state.display_synced): void {
      const before = s.state.display_profiles;
      const profile = normalizeDisplayProfile(patch, before[side]);
      const profiles = linked ? { L: profile, R: structuredClone(profile) } : { ...before, [side]: profile };
      setDisplayProfiles(profiles);
      persistPreferences("display_profiles");
      const rectifyChanged = SIDES.some(eye => before[eye].rectify !== profiles[eye].rectify);
      const gainsChanged = SIDES.some(eye => before[eye].preview_gain !== profiles[eye].preview_gain ||
        Object.keys(before[eye].scan_gains).some(mode => before[eye].scan_gains[mode as ScanMode] !== profiles[eye].scan_gains[mode as ScanMode]));
      if (rectifyChanged || gainsChanged) void queueScanOp(async () => {
        if (rectifyChanged) {
          const failure = buildRectify();
          if (failure !== null) await abortScanNow(`flip pipe rebuild failed: ${errorLine(failure)}`);
        }
        if (gainsChanged) await applyProfileGainNow();
      });
    }

    async function applyEyeGain(side: Side, context: GainContext): Promise<void> {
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
        persistPreferences("display_profiles");
      }
      await lease.reconfigure(() => {
        if (!gainSnapshots[side]) gainSnapshots[side] = snapshotGain(lease.camera);
        applyGain(lease.camera, want);
      });
      if (side === "L") s.setState("gain", want);
    }

    /** Runs on the timing queue so gain changes cannot interleave with
     * camera arming or with restoring the preview profile. */
    async function applyProfileGainNow(context: GainContext = gainContext()): Promise<void> {
      for (const side of SIDES) {
        const applied = context === "preview" ? context : splitRun?.lanes[side]?.built.profile.scan_mode ?? context;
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
      for (const side of SIDES) {
        const snap = gainSnapshots[side];
        if (!snap) continue;
        if (t)
          try {
            await t.leases[side].reconfigure(() =>
              restoreGain(t.leases[side].camera, snap),
            );
          } catch {
            // best-effort — the lease may already be releasing
          }
        delete gainSnapshots[side];
      }
    }

    // --- ring reader (spec §reader) -----------------------------------------
    // OPTIONAL per-eye chip decoders (default OFF): each enabled eye owns its
    // own vision worker and latest-frame/credit pump over the view pipe — the triangle scan's FLIP pipes
    // while they exist (spec §triangle-flip), else the rectify pipes, else the
    // RAW convert pipes — with the pixel work further gated on the scan (an
    // un-scanned frame holds no ring).

    type DecoderNode = {
      kind: DecoderKind;
      pipeId: string;
      pipeEpoch: number;
      spec: PipeSpec;
      worker: VisionWorkerHandle;
      dispose(): void;
    };
    const decoderNodes: Partial<Record<Side, DecoderNode>> = {};
    const checker: Record<Side, CheckerReadout | null> = { L: null, R: null };
    const checkerContext: Partial<Record<Side, { signature: string; id: string }>> = {};
    let nextCheckerContext = 0;
    let nextInspectionId = 0;
    const inspectionIds: Record<Side, number | null> = { L: null, R: null };
    const inspections: Partial<Record<Side, {
      frame: DecoderInspection;
      external?: Promise<CaptureTelemetryResource>;
    }>> = {};
    let decoderPsfVisible = false;
    const psfFocus: Record<Side, DecoderPsfFocus | null> = { L: null, R: null };
    const checkerCollections = createCheckerCollections(progress =>
      s.telemetry({ checker_collecting: progress }));
    closeCheckerCollections = checkerCollections.close;

    function decoderKind(side: Side): DecoderKind | null {
      const options = s.state.decoder_eyes[side];
      return options.enabled ? options.kind === "checker" ? "checker" : "pixels" : null;
    }

    function checkerActive(side: Side): boolean {
      const profile = appliedScans[side]?.profile;
      return scanActive && decoderKind(side) === "checker" && !!profile && !profile.scan_fourier &&
        (profile.scan_mode === "triangle" || profile.scan_mode === "sawtooth");
    }

    function checkerSignature(side: Side): string {
      const node = decoderNodes[side];
      return JSON.stringify({
        scan: appliedScans[side]?.revision, active: checkerActive(side),
        pipe: node?.pipeId, epoch: node?.pipeEpoch,
      });
    }

    function clearChecker(side: Side): void {
      checker[side] = null;
      checkerCollections.cancel(side);
      s.telemetry({ checker: { ...checker } });
    }

    const axisCache: Partial<Record<Side, {
      built: EyeScanBuild;
      rectified: boolean;
      flipPipe: boolean;
      width: number;
      height: number;
      axes: ReturnType<typeof decoderAxes> | undefined;
    }>> = {};
    function linearDecoderAxes(side: Side, spec?: PipeSpec): ReturnType<typeof decoderAxes> | undefined {
      const t = triple;
      const built = appliedScans[side]?.built;
      if (!t?.undistort || !spec || !built || built.profile.scan_fourier || (built.profile.scan_mode === "ellipse" || built.profile.scan_mode === "zigzag")) return;
      const rectified = !!rectifyIds[side];
      const flipPipe = !!flips[side];
      const { width, height } = spec;
      const cached = axisCache[side];
      if (cached?.built === built && cached.rectified === rectified && cached.flipPipe === flipPipe && cached.width === width && cached.height === height)
        return cached.axes;
      const key = side === "L" ? "left" : "right";
      const modelOrigin = { x: width / 2, y: height / 2 };
      const nominal = t.conv.V2A[side](built.neutral);
      const center = t.conv.A2P.C(nominal, false);
      const points = [];
      const samples = built.spec.samples;
      for (let i = 0; i < samples.length; i += Math.max(1, Math.floor(samples.length / 24))) {
        const ideal = t.conv.A2P.C(t.conv.V2A[side](samples[i]![key]), false);
        points.push({ x: modelOrigin.x + ideal.x - center.x, y: modelOrigin.y + ideal.y - center.y });
      }
      const matrix = rectified ? undefined : Array.from(t.conv.A2H[side](nominal) as unknown as Float64Array);
      const axis = projectedDecoderAxis(points, modelOrigin, matrix);
      const axes = axis ? decoderAxes(axis, flipPipe ? built.flips : []) : undefined;
      axisCache[side] = { built, rectified, flipPipe, width, height, axes };
      return axes;
    }

    function checkerParams(side: Side): Record<string, unknown> {
      const signature = checkerSignature(side);
      let context = checkerContext[side];
      if (context?.signature !== signature) {
        clearChecker(side);
        context = checkerContext[side] = { signature, id: `${side}-${++nextCheckerContext}` };
      }
      const axes = linearDecoderAxes(side, decoderNodes[side]?.spec);
      const options: CheckerDecoderOptions & { enabled: boolean } = {
        contextId: context.id,
        enabled: checkerActive(side),
        ...(axes ? { trajectory: { scanAxis: axes.primary } } : {}),
        ...(axes?.alternate ? { trajectoryAlternates: [{ scanAxis: axes.alternate }] } : {}),
      };
      return { kind: "mirror-checker", enabled: options.enabled, psf: decoderPsfVisible, psfFocus: { ...psfFocus }, roles: { [side]: options } };
    }

    function onCheckerResult(result: VisionResult, side: Side): void {
      const value = result.values[side] as CheckerReadout | undefined;
      if (!checkerActive(side) || !value || value.source.contextId !== checkerContext[side]?.id) return;
      checker[side] = value;
      s.telemetry({ checker: { ...checker } });
    }
    let ringNode: { dispose(): void } | null = null;
    const ring: { L: RingReadout | null; R: RingReadout | null } = {
      L: null,
      R: null,
    };

    /** Carry the last SUCCESSFUL read through failures so the decoded value
     *  stays on screen while frames drop (spec ring-code.md §error recovery). */
    function mergeReadout(side: Side, next: RingReadout): RingReadout {
      if (next.ok) return next;
      const prev = ring[side];
      const last = prev?.ok
        ? { text: prev.text ?? "", hex: prev.hex ?? "" }
        : prev?.last;
      return last ? { ...next, last } : next;
    }

    function onRingResult(r: VisionResult, owner:Side): void {
      if (!scanActive) return;
      // The per-eye debug strips (spec §ring-views) ride the session frame
      // channels; the worker only emits them while a histogram is on screen.
      for (const f of r.frames) {
        const side = f.name.endsWith("-R") ? "R" : "L";
        if(side!==owner||!currentDecoderResult(side,r.values[side] as RingReadout|undefined))continue;
        s.frame(
          side === "R" ? "ring-R" : "ring-L",
          makeMat(new Uint8Array(f.buffer), [f.height, f.width], f.channels),
        );
      }
      let changed = false;
      for (const side of SIDES) {
        const value = r.values[side] as RingReadout | undefined;
        if (side!==owner||!currentDecoderResult(side,value)) continue;
        ring[side] = mergeReadout(side, value!);
        changed = true;
      }
      if (changed) s.telemetry({ ring: { L: ring.L, R: ring.R } });
    }

    /** The reader only runs while the scan does, and only builds debug strips
     *  while a histogram stage is selected; no node ⇒ nothing to push. */
    const decoderEpoch = new DecoderEpoch();
    const decoderModes: Record<Side,string>={L:"ring",R:"ring"};
    function currentDecoderResult(side:Side,value:RingReadout|undefined):boolean {
      const profile = splitRun?.lanes[side]?.built.profile ?? s.state.scan_profiles[side];
      return !profile.scan_fourier && profile.scan_mode !== "zigzag" && decoderKind(side) === "pixels" && decoderEpoch.accepts(side,value,decoderModes[side]);
    }
    function decoderParams(): Record<string, unknown> {
      const profiles = Object.fromEntries(SIDES.map(side => [side, splitRun?.lanes[side]?.built.profile ?? s.state.scan_profiles[side]]));
      let changed=false;
      const roles=Object.fromEntries(SIDES.map(side => {
        const profile=profiles[side], mode=splitReadouts[side]?.mode ?? profile.scan_mode;
        const options=s.state.decoder_eyes[side];
        const unsupported = !!profile.scan_fourier || mode === "zigzag";
        const enabled = decoderKind(side) === "pixels";
        const scanMode=mode === "ellipse" || mode === "zigzag" ? "ring" : mode;
        decoderModes[side]=scanMode;
        const algorithm = mode === "ellipse" ? undefined : options.algorithm ?? "adaptive";
        const packetPlugin = mode === "ellipse" && options.view === "segments" ? "mirror-link" : undefined;
        if(decoderEpoch.update(side,JSON.stringify({profile,enabled:scanActive&&enabled,packetPlugin,algorithm}))){ring[side]=null;changed=true;}
        if (unsupported && scanActive && enabled) {
          ring[side] = { ok: false, circle: null, grid: { status: "unresolved", rows: [], quality: 0,
            reason: mode === "zigzag" ? "Zigzag scans do not support chip decoding." : "Custom Fourier paths are not supported by the chip decoder. Clear scan_fourier to use a named preset." } };
          changed = true;
        }
        const axes = linearDecoderAxes(side, decoderNodes[side]?.spec);
        return [side, {
          enabled: scanActive && enabled && !unsupported,
          debug: mode === "ellipse" && options.view !== "off" && !unsupported,
          scanMode, packetPlugin, algorithm, alternating: !!alternatingPipes[side], profileRevision: decoderEpoch.revision(side), profile,
          alternatingPeriodNs: alternatingPipes[side] && algorithm === "adaptive"
            ? (splitRun?.lanes[side]?.built.spec.periodUs ?? scanDefinition(profile).periodUs) * 1000 : undefined,
          linearAxis: axes?.alternate ? undefined : axes?.primary,
        }];
      }));
      if(changed)s.telemetry({ring:{L:ring.L,R:ring.R}});
      return { enabled: scanActive, roles };
    }
    function decoderEnabled(): boolean { return SIDES.some(side=>s.state.decoder_eyes[side].enabled); }
    function pushRingEnabled(): void {
      const params=decoderParams();
      const roles=params.roles as Record<string,unknown>;
      const failures:unknown[]=[];
      for (const side of SIDES) {
        const node = decoderNodes[side];
        try {
          node?.worker.sendParams(node.kind === "checker" ? checkerParams(side) : { ...params, roles: { [side]: roles[side] } });
        } catch (e) { failures.push(e); }
      }
      if(failures.length)throw failures[0];
    }
    function syncDecoderNode(): void {
      for (const side of SIDES) {
        const node = decoderNodes[side];
        if (node && (node.kind !== decoderKind(side) ||
            (triple && node.pipeId !== decoderSource(triple, side, node.kind)))) disposeDecoderEye(side);
      }
      if(decoderEnabled()) buildRingNode(); else disposeRingNode();
      for(const side of SIDES) if(!s.state.decoder_eyes[side].enabled) ring[side]=null;
      s.telemetry({ring:{L:ring.L,R:ring.R}});
      pushRingEnabled();
    }

    /** Drop the published readouts. The annotations assert a decode of THIS
     *  frame; once the scan stops, the frames are free-running and un-scanned,
     *  so keeping the last one on screen would be a lie. */
    function resetRingTelemetry(): void {
      if (!ring.L && !ring.R) return;
      ring.L = ring.R = null;
      s.telemetry({ ring: { L: null, R: null } });
    }

    /** Each enabled eye owns its selected view pipe, worker and profiler row.
     * Consumer disposal always precedes source retirement. */
    function disposeDecoderEye(side:Side): void {
      const node=decoderNodes[side];
      if (node?.kind === "checker") {
        delete checkerContext[side];
        clearChecker(side);
      }
      delete decoderNodes[side];
      decoderEpoch.invalidate(side);
      ring[side]=null;
      try {node?.dispose();} finally {
        if(!SIDES.some(s=>decoderNodes[s]))ringNode=null;
        s.telemetry({ring:{L:ring.L,R:ring.R}});
      }
    }

    function buildRingNode(): void {
      const t=triple;
      if(!t)return;
      const created:Side[]=[];
      try {for(const side of SIDES){
        const kind = decoderKind(side);
        if (!kind || decoderNodes[side]) continue;
        const graphKind = kind === "checker" ? "checker-decoder" : "chip-decoder";
        const node=`${nodeId.win("mirror-link",graphKind)}/${side}`;
        const pipeId = decoderSource(t, side, kind);
        const { handle, release } = leasePipe(broker, pipeId);
        let unregister:(()=>void)|undefined;
        try {
          const pipe = visionPipeInput(side, handle);
          unregister=registerGraphWiring({
            nodes:[{id:node,kind:graphKind,owner:"win/mirror-link",output:{kind:"analysis",schema:graphKind},transport:"worker"}],
            edges:[{from:pipeId,to:node,port:side,type:{kind:"frame",pixelFormat:"RGBA8",dtype:"U8"}}],
          });
          const params = decoderParams(), roles = params.roles as Record<string, unknown>;
          const initial = kind === "checker" ? { kind: "mirror-checker", enabled: false } : { kind: "ring", ...params, roles: { [side]: roles[side] } };
          const worker = createVisionWorker({ pipes: [pipe], params: initial, meterName: node },
            result => kind === "checker" ? onCheckerResult(result, side) : onRingResult(result, side));
          const retireWiring = unregister;
          decoderNodes[side] = { kind, pipeId, pipeEpoch: handle.epoch, spec: handle.spec, worker, dispose() {
            try { worker.terminate(); } finally { try { retireWiring(); } finally { release(); } }
          }};
        } catch(e) {
          try { unregister?.(); } finally { release(); }
          throw e;
        }
        // Ownership has transferred to the decoder. If initialization fails
        // from here on, only the outer rollback should tear down the worker.
        created.push(side);
        ringNode = { dispose: disposeRingNode };
        const { worker } = decoderNodes[side]!;
        if (kind === "checker") worker.sendParams(checkerParams(side));
        else if (scanActive) {
          const next = decoderParams();
          worker.sendParams({ ...next, roles: { [side]: (next.roles as Record<string, unknown>)[side] } });
        }
      }} catch(e) {
        // A failed initial build cannot leave the first eye attached while
        // activation is refusing. A pre-existing healthy peer is not touched.
        for(const side of created)try{disposeDecoderEye(side);}catch(cleanup){report("mirror-link",`decoder cleanup failed: ${errorLine(cleanup)}`,"error");}
        throw e;
      }
    }

    function disposeRingNode(): void {
      const failures:unknown[]=[];
      for(const side of SIDES)try {disposeDecoderEye(side);}catch(e){failures.push(e);}
      ringNode=null;
      if(failures.length)throw failures[0];
    }

    /** Rebind only affected eye workers; a healthy peer keeps its pump/credit. */
    function rebindRingNode(sides:readonly Side[]=SIDES): void {
      if(!ringNode)return;
      for(const side of sides)disposeDecoderEye(side);
      buildRingNode();
    }

    // --- rectification (spec §views) ----------------------------------------
    // One homography undistort pipe per eye, warped with the mirrors' NOMINAL
    // pose — the scan center, no scan offset — and re-pushed whenever that pose
    // moves. The brick's ParamRing holds the newest sample for every later
    // frame, so there is no feeder.

    const rectifyIds: Partial<Record<Side, string>> = {};
    /** The H last pushed per eye — an input that leaves the center pose
     *  where it was (a pattern-shape edit) pushes nothing. */
    const pushedH: Partial<Record<Side, Float64Array>> = {};
    /** Rectify pipes may be built: from the lease until teardown begins. */
    let rectifyAllowed = false;

    /** The fovea pipe the flip bricks and the ring reader chain on: the
     *  rectify pipe while it exists, else the raw convert pipe. */
    function decoderSource(t: CalibratedTriple, side: Side, kind: DecoderKind): string {
      // The signed reader needs both exposures, including saturation. The original
      // algorithm still consumes the centered difference shared with the preview.
      return (kind === "pixels" && s.state.decoder_eyes[side].algorithm === "original"
        ? alternatingPipes[side]?.pipeId : undefined)
        ?? flips[side]?.pipeId ?? foveaSource(t, side);
    }

    function foveaSource(t: CalibratedTriple, side: Side): string {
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
      for (const side of SIDES) {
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

    /** Take the fovea consumers (ring reader, flip bricks) off the fovea
     *  pipes, run `swap`, then — outside the teardown drain — re-attach them
     *  to whatever the fovea pipes now are. Returns the flip rebuild's
     *  failure (null when none). */
    function rebindFoveaConsumers(swap: () => void): unknown {
      const hadRing = ringNode !== null;
      const hadScanPipes = SIDES.some(side => flips[side] || alternatingPipes[side] || rasterPipes[side]);
      if (hadRing) disposeRingNode();
      if (hadScanPipes) retireScanPipes();
      swap();
      let failure: unknown = null;
      if (hadScanPipes && triple && scanAllowed)
        try {
          if(splitRun?.lanes.L && splitRun.lanes.R)buildSplitScanPipes({L:splitRun.lanes.L.built,R:splitRun.lanes.R.built}, SIDES);
        } catch (e) {
          failure = e;
        }
      if (hadRing && scanAllowed) buildRingNode();
      return failure;
    }

    /** Advertise one rectify pipe per eye, push the nominal H, publish
     *  `rectifyPipes`, and move the consumers onto them. Idempotent; a no-op
     *  without a leased, calibrated triple or with `rectify` off. Returns the
     *  flip rebuild's failure (null when none). */
    function buildRectify(): unknown {
      const t = triple;
      if (!t?.undistort || !rectifyAllowed) return null;
      const enable = SIDES.filter(side => s.state.display_profiles[side].rectify && !rectifyIds[side]);
      const disable = SIDES.filter(side => !s.state.display_profiles[side].rectify && rectifyIds[side]);
      if (!enable.length && !disable.length) return null;
      const built: Partial<Record<Side, string>> = {};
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
     *  back), the ring reader and the flip bricks let go, the pipes retire,
     *  and — outside the teardown drain — the consumers re-attach to the raw
     *  pipes. Best-effort per pipe. Returns the flip rebuild's failure. */
    function retireRectify(): unknown {
      const ids = SIDES.flatMap((side) => rectifyIds[side] ?? []);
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
    function checkerCollectionSource(side: Side): CheckerCollectionSource | null {
      const { armed, count } = s.state.checker_capture[side];
      if (!armed) return null;
      const t = triple;
      const node = decoderNodes[side];
      const context = checkerContext[side];
      const applied = appliedScans[side];
      if (!t || !scanAllowed || !checkerActive(side) || node?.kind !== "checker" || !context || !applied)
        return null;
      const settingsSignature = () => JSON.stringify({
        scan: s.state.scan_profiles[side],
        display: s.state.display_profiles[side],
        pose: centerAngles(),
        target: targetAngle,
        trim: eyeTrim[side],
      });
      const settings = settingsSignature();
      const { built, ...trajectory } = applied;
      const warp = pushedH[side];
      const calibrations = cameraIntrinsics[side];
      const timing = splitTiming[side];
      const nominalAngle = t.conv.V2A[side](built.neutral);
      const afterSeq = checker[side]?.source.seqExact;
      const requestedAtNs = hostNowNs().toString();
      const mode = applied.profile.scan_mode;
      const metadata = {
        image: {
          source: "checker-decoder-input",
          preprocessing: {
            converted_from_sensor: true,
            rectified: !!rectifyIds[side],
            flip_pipe: !!flips[side],
            vertical_flip_by_marker: flips[side] ? built.flips : [],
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
          exposure: timing ? {
            mode: timing.exposure_mode,
            timed_duration_us: timing.exposure_mode === "Timed" ? timing.exposure_us : null,
            trigger_widths_us: timing.exposure_mode === "TriggerWidth"
              ? built.spec.markers?.map(marker => marker.pulseUs) ?? [] : null,
            frame_rate_readback_hz: timing.frame_rate,
          } : null,
        },
        calibration: {
          triple_config_path: t.configPath,
          rectification_homography: warp ? Array.from(warp) : null,
          nominal_raw_to_rectified: Array.from(t.conv.A2H[side](nominalAngle) as unknown as Float64Array),
          fovea_intrinsic: calibrations,
          wide_intrinsic: t.undistort?.calibration ?? null,
          measured_magnification: t.magnification[side],
        },
        trajectory: {
          ...trajectory,
          period_us: built.spec.periodUs,
          nominal_pose: { angle_rad: nominalAngle, voltage_v: built.neutral },
          markers: built.spec.markers,
          ...eyeScanVoltageMetadata(side, built),
          optical_axis_hints: linearDecoderAxes(side, node.spec) ?? null,
          exact_trigger_join: false,
        },
        requested_at_host_ns: requestedAtNs,
        context_id: context.id,
      };
      let requested = afterSeq;
      return {
        side, count, afterSeq,
        unavailable: checker[side]?.ok ? undefined : "No detected checker cells at capture time",
        metadata: JSON.parse(JSON.stringify(metadata, captureJsonReplacer)),
        current: () => scanAllowed && triple === t && decoderNodes[side] === node &&
          checkerContext[side] === context && checkerSignature(side) === context.signature &&
          splitTiming[side] === timing && settingsSignature() === settings,
        sample: async () => {
          const readout = checker[side];
          const seq = readout?.source.seqExact;
          if (!readout?.ok || !seq || seq === requested) return null;
          requested = seq;
          const external = captureTelemetryResource(blinkCodeTelemetry, "checker");
          const [frame, telemetry] = await Promise.all([
            node.worker.captureCheckerFrame(side, context.id, seq),
            external,
          ]);
          return frame && telemetry ? { ...frame, externalTelemetry: telemetry.snapshot } : frame;
        },
      };
    }

    let centerPipe: {
      shmName: string;
      maxBytes: number;
      channels: number;
    } | null = null;

    /** The scan + reader context an offline decode needs next to the pixels. */
    function mirrorLinkMeta(): Serializable {
      const t = triple;
      const A = t ? centerAngles() : null;
      const V = t ? centerVolts() : null;
      const g = patternParams();
      const applied = Object.fromEntries(SIDES.map(side => {
        const record = appliedScans[side];
        if (!record || !scanActive) return [side, null];
        const { built, ...snapshot } = record;
        const lane = splitRun?.lanes[side], observed = lastControllerOutcomes[side];
        const observation = observed?.built === built &&
          (snapshot.trajectory_id === null || observed.value.trajectory_id === snapshot.trajectory_id) ? observed.value : null;
        return [side, { ...snapshot,
          optical_lock: phaseFeedback[side],
          applied_trim_ns: lane?.built === built && observation ? trimAtCycle(lane, observation.cycle) : 0,
          state_at_capture: lane?.built === built ? lane.trajectory.state : 'awaiting-retune',
          last_controller_observation: observation,
        }];
      })) as Record<Side, (Omit<AppliedScanRecord, 'built'> & { state_at_capture: string; last_controller_observation: object | null }) | null>;
      const left = applied.L?.profile;
      const appliedPattern = left ? { mode: left.scan_mode, fourier: left.scan_fourier ?? null,
        axis_deg: left.scan_axis_deg, amp_deg: left.scan_mode === "zigzag" && !left.scan_fourier ? left.zigzag_amp_x : left.scan_amp, ratio: left.scan_ratio,
        windows: patternWindows(left),
        ...(left.scan_mode === "zigzag" && !left.scan_fourier ? { zigzag: zigzagMetadata(left) } : {}),
        phase_rad: left.scan_mode === "ellipse" ? left.scan_phase : profilePhaseRad(left),
        schedule_phase_rad: profilePhaseRad(left), invert: left.scan_invert,
        tri_rise_share: left.tri_rise_share, tri_trigger_rise: left.tri_trigger_rise, tri_trigger_fall: left.tri_trigger_fall } : null;
      return {
        scan: activeScan,
        scan_synced: s.state.scan_synced,
        scan_eyes: splitReadouts,
        scan_profiles: { L: applied.L?.profile ?? null, R: applied.R?.profile ?? null },
        pattern: appliedPattern,
        scan_provenance: {
          scope: 'applied-at-capture', exact_frame_match: false, captured_at_ns: hostNowNs().toString(),
          eyes: applied,
          note: 'Last confirmed controller tables at snapshot time; raw capture frames are not joined to trajectory outcomes. During retuning a lane may be stopped while its previous confirmed profile remains recorded.',
        },
        decoder_eyes: structuredClone(s.state.decoder_eyes),
        requested_scan_profiles: structuredClone(s.state.scan_profiles),
        requested_pattern: {
          mode: scanMode(),
          fourier: s.state.scan_fourier,
          axis_deg: g.axis,
          amp_deg: scanMode() === "zigzag" && !s.state.scan_fourier ? s.state.zigzag_amp_x : g.amp,
          ratio: g.ratio,
          tri_rise_share: s.state.tri_rise_share,
          tri_trigger_rise: s.state.tri_trigger_rise,
          tri_trigger_fall: s.state.tri_trigger_fall,
          windows: patternWindows(s.state),
          ...(scanMode() === "zigzag" && !s.state.scan_fourier ? { zigzag: zigzagMetadata(s.state) } : {}),
          phase_rad: scanMode() === "ellipse" ? s.state.scan_phase : profilePhaseRad(s.state),
          schedule_phase_rad: profilePhaseRad(s.state),
          invert: s.state.scan_invert,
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
        // The CENTER pose's homographies — recorded for reference only; the
        // saved fovea frames are deliberately UNWARPED (see below).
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

    function freezeInspection(side: Side, request: DecoderInspectionRequest): DecoderInspection {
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
      const applied = scanActive ? appliedScans[side] : undefined;
      const lane = splitRun?.lanes[side];
      const scan = applied ? freezeEyeScan(side, applied.built, applied.timing, {
        scope: "applied-at-freeze",
        exact_frame_match: false,
        captured_at_ns: hostNowNs().toString(),
        revision: applied.revision,
        run_id: applied.run_id,
        trajectory_id: applied.trajectory_id,
        state_at_capture: lane?.built === applied.built ? lane.trajectory.state : "awaiting-retune",
      }) : null;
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
        id: ++nextInspectionId,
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
    function captureSnapshot(reset: boolean, indexed: boolean): CaptureShot {
      const shot = rawTripleShot({
        reset,
        indexed,
        stackCount: Math.max(1, s.state.cap_stack),
        note: "mirror-link: unwarped ring frames (a scanned frame has no single mirror pose)",
      });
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

    /** One side's latest match, lifted to absolute undistorted-wide px. */
    type SideMatch = {
      center: Point2d;
      score: number;
      seq: number;
      at: number;
      epoch: number;
    };

    let stripSlice: SliceHandle | null = null;
    let stripScale: ScaleHandle | null = null;
    const needleScales: Partial<Record<Side, ScaleHandle>> = {};
    let vergeNode: PidNodeHandle<SlewPair> | null = null;
    let vergenceNode: { dispose(): void } | null = null;
    let vergenceStatus = "off";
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
    let stripScaleFactor = 1;
    let lastVergeStep = 0;
    let lastSteppedSeq = -1;
    let lastDofWrite = 0;
    /** A Verge/Shift slider is under the pointer — the write-back would yank a
     *  fully-controlled knob mid-drag (spec §targeting). */
    let dofHeld = false;
    const latestMatch: Partial<Record<Side, SideMatch>> = {};
    /** Capture-epoch target ring (spec disparity-scope §capture-epoch-target). */
    const targetRing: TargetSample[] = [];

    const MATCH_IDS = {
      L: nodeId.win("mirror-link", "match", "L"),
      R: nodeId.win("mirror-link", "match", "R"),
    } as const;

    function vergeLimit(): number {
      return distanceToVerge(VERGE_MIN_DISTANCE_MM, s.state.baseline);
    }

    function syncGains(t: VergenceTuning): void {
      const panLim: [number, number] = [-SHIFT_LIMIT, SHIFT_LIMIT];
      const p = { kp: t.pan[0], ki: t.pan[1], kd: t.pan[2], limits: panLim };
      pan.setParams({ x: p, y: p });
      verge.setParams({ kp: t.depth[0], ki: t.depth[1], kd: t.depth[2] });
      v_shift.setParams({
        kp: t.v_shift[0],
        ki: t.v_shift[1],
        kd: t.v_shift[2],
        limits: [-VSHIFT_LIMIT, VSHIFT_LIMIT],
      });
    }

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
      s.setState("verge", verge.value);
      s.setState("shift", deg(v_shift.value));
      publishScanGeometry(); // `pan` moves the pattern without touching state
    }

    // --- magnification + crop geometry (spec disparity-scope §magnification) --
    // MirrorLink has no zoom knob: the resolution order starts at the triple's
    // stored override, then the calibration-measured ratio, then 1.

    function measuredMatchZoom(): number | null {
      if (!triple) return null;
      const { L, R } = triple.magnification;
      if (L !== null && R !== null) return (L + R) / 2;
      return L ?? R;
    }

    function matchZoom(): number {
      return matchMagnification(
        measuredMatchZoom(),
        0,
        triple?.zoomOverride ?? null,
      );
    }

    /** The needle scaler's zoom + BASE DIMS, paired by the zoom's units —
     *  measured → fovea dims, nominal → center dims (spec §needle-geometry). */
    function needleGeometry(): { zoom: number; base: Size } {
      const override = triple?.zoomOverride ?? null;
      const measured = measuredMatchZoom();
      const overrideWins =
        override != null && Number.isFinite(override) && override > 0;
      const measuredWins =
        !overrideWins &&
        measured != null &&
        Number.isFinite(measured) &&
        measured > 0;
      return {
        zoom: matchMagnification(measured, 0, override),
        base: measuredWins ? foveaDims : wide,
      };
    }

    function effectiveScale(): number {
      const ratio = Math.max(0, Math.min(1, s.state.tuning.scale));
      return 1 + (matchZoom() - 1) * ratio;
    }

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

    /** The match strip: the center tile expanded by `expand_x`/`expand_y`,
     *  centered on the RAW dragged target (where we look for the fovea). */
    function stripRect(): Rect {
      const z = Math.max(1, matchZoom());
      const t = s.state.tuning;
      return clampToWide(
        RECT.fromCenter(target, {
          width: (wide.width / z) * t.expand_x,
          height: (wide.height / z) * t.expand_y,
        }),
      );
    }

    function steerStrip(): void {
      if (wide.width) stripSlice?.steer(stripRect());
    }

    /** Retune the strip ratio + both needles — every side must land at the same
     *  px-per-wide-px (CCOEFF matching is not scale-invariant). */
    function retuneScalers(): void {
      if (!wide.width) return;
      stripScaleFactor = effectiveScale();
      stripScale?.retune({ ratio: stripScaleFactor });
      const g = needleGeometry();
      const size = foveaTileSize({
        width: g.base.width,
        height: g.base.height,
        zoom: g.zoom,
        scale: stripScaleFactor,
      });
      const dsize = {
        width: Math.max(1, Math.round(size.width)),
        height: Math.max(1, Math.round(size.height)),
      };
      needleScales.L?.retune({ dsize });
      needleScales.R?.retune({ dsize });
    }

    // --- the join + the control step (spec disparity-scope §match-join) ------

    function onMatch(side: Side, r: VisionResult): void {
      if (
        !vergenceEngaged ||
        (vergenceOwner === "automatic" &&
          (automaticVergenceRun?.expired || startsPending > 0))
      )
        return;
      const v = r.values as unknown as TemplateMatchValues;
      vergeNode?.ingest(side === "L" ? "l" : "r");
      // Lift out of scaled-strip space (/s → full-res strip-local px) + the
      // frame's crop origin → absolute undistorted-wide px.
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
      // ABSOLUTE wide px, not strip-local: the wide view draws these directly.
      const abs = {
        rect: {
          ...rectFull,
          x: v.origin.x + rectFull.x,
          y: v.origin.y + rectFull.y,
        },
        score: v.score,
      };
      s.telemetry(side === "L" ? { match_left: abs } : { match_right: abs });
      const other = latestMatch[side === "L" ? "R" : "L"];
      if (!other || m.seq < other.seq) return; // pair incomplete — wait
      if (
        matchPartnerStale({
          ageMs: now() - other.at,
          seqGap: m.seq - other.seq,
        })
      ) {
        vergenceStatus = "hold: match stale";
        publishVergenceStatus();
        return;
      }
      // One control step per PAIR (kd explosion; spec §match-join).
      const pairSeq = Math.min(m.seq, other.seq);
      if (pairSeq <= lastSteppedSeq) return;
      lastSteppedSeq = pairSeq;
      runVergence({
        l: (side === "L" ? m : other).center,
        r: (side === "R" ? m : other).center,
        target: targetAtEpoch(targetRing, v.deviceTimestamp, target),
        scores: {
          l: (side === "L" ? m : other).score,
          r: (side === "R" ? m : other).score,
        },
        overridden: false, // no drag override in this app — steer re-seeds instead
      });
    }

    /** The control law, run inside the pid node's step. Returns the commanded
     *  CENTER volts; on any hold it returns the held pose so the mirrors freeze
     *  rather than wind down. */
    function vergenceStep(projection: ScopeProjection): SlewPair {
      const held = centerVolts();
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
      vergenceStatus = "tracking";
      // The step moved the integrators and `heldDof` reads them, so the pose
      // chain IS the reconstruction — evaluated against the LIVE target (only
      // the PID ERROR uses the capture-epoch one; spec §capture-epoch-target).
      return centerVolts();
    }

    function runVergence(projection: ScopeProjection): void {
      if (!vergeNode) return;
      outputOf(vergeNode.step(() => vergenceStep(projection)));
      publishVergenceStatus();
      writeBackDof(); // republishes the geometry → the idle pose + any restart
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

    /** Build the strip/needle/match/pid chain and engage. Idempotent. */
    /** Local mirror of the published refusal — the runtime hands no telemetry
     *  back, and the `startVergence` command reports the reason it just set. */
    let vergenceBlocked: string | null = null;
    function publishVergenceBlocked(reason: string | null): void {
      vergenceBlocked = reason;
      s.telemetry({ vergence_blocked: reason });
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
        publishVergenceBlocked("no camera triple leased");
        return false;
      }
      if (!t.undistort) {
        publishVergenceBlocked("the wide camera has no undistort calibration");
        return false;
      }
      if (!wide.width) {
        publishVergenceBlocked("wide frame size unknown");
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

      const workers: Partial<Record<Side, VisionWorkerHandle>> = {};
      let unregister = () => {};
      const node = {
        dispose() {
          // Stop reading BEFORE the consumer gate drops (FIFO teardown).
          for (const side of SIDES) {
            workers[side]?.terminate();
            delete latestMatch[side];
          }
          vergeNode?.dispose();
          vergeNode = null;
          unregister();
          for (const lease of leases) lease.release();
          for (const side of SIDES) {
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

        stripScaleFactor = effectiveScale();
        stripSlice = createSlicePipe(
          sliceSeam,
          cSourceId,
          nodeId.slice(serialC, "vergence-strip"),
          { rect: stripRect(), maxWidth: wide.width, maxHeight: wide.height },
        );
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
        // The needle source is the RAW fovea CONVERT pipe (spec §needle-geometry):
        // a homography-warped fovea has already divided by the magnification once,
        // and the needle scaler's dsize divides again.
        for (const side of SIDES) {
          const cam = t.leases[side].camera;
          const src = nodeId.convert(cam.serial);
          needleScales[side] = createScalePipe(
            scaleSeam,
            src,
            nodeId.scale(src, "vergence-needle"),
            {
              params: { dsize: dsize0 },
              maxWidth: cam.getFeatureInt("Width"),
              maxHeight: cam.getFeatureInt("Height"),
            },
          );
        }
        const rgba = {
          kind: "frame",
          pixelFormat: "RGBA8",
          dtype: "U8",
        } as const;
        const analysis = { kind: "analysis", schema: "template-match" } as const;
        unregister = registerGraphWiring({
          nodes: SIDES.map((side) => ({
            id: MATCH_IDS[side],
            kind: "template-match",
            owner: "win/mirror-link",
            output: analysis,
            transport: "worker" as const,
          })),
          edges: SIDES.flatMap((side) => [
            {
              from: needleScales[side]!.pipeId,
              to: MATCH_IDS[side],
              port: "needle",
              type: rgba,
            },
            {
              from: stripScale!.pipeId,
              to: MATCH_IDS[side],
              port: "haystack",
              type: rgba,
            },
          ]),
        });
        for (const side of SIDES)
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
        vergeNode = createPidNode<SlewPair>({
          id: nodeId.win("mirror-link", "pid"),
          kind: "pid",
          owner: "win/mirror-link",
          inputs: [
            { from: MATCH_IDS.L, port: "l" },
            { from: MATCH_IDS.R, port: "r" },
          ],
          // Its output is the CENTER pose the "mirror-link" position input (and,
          // scanning, the trajectory) is built around.
          outputs: [{ to: nodeId.controller(), port: "mirror-link" }],
          controllers: { pan, verge, v_shift },
        });
      } catch (e) {
        vergenceNode = null;
        node.dispose();
        throw e;
      }
      vergenceEngaged = true;
      vergenceOwner = owner;
      lastVergeStep = now();
      lastSteppedSeq = -1;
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
      id: "recorder/mirror-link",
      broker,
      rawPipes,
      compress: compressSeam,
      externalTelemetry: blinkCodeTelemetry,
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

    // --- actuation (spec §actuation) ---------------------------------------

    let lastVoltEmit = 0;
    const lastActuateMs = 0;
    const actuateMsStats = new RollingStats(0.9, 2, "ms");
    /** Pacer tick INTERVAL: the 1 ms loop slews the idle pose, so any stall on
     *  the orchestrator loop (an allocation, a synchronous native call) is an
     *  idle pose that lags. Metered so the rig can see it — the scan itself
     *  runs on the MCU, so this meters THIS loop, never the pattern. */
    const tickGapMsStats = new RollingStats(0.9, 2, "ms");

    /** The whole `perf` telemetry object (one key — a patch replaces it). */
    function perfTelemetry(): {
      actuateMs: { mean: number; max: number };
      tickGapMs: { mean: number; max: number };
      trajectory: TrajectoryTelemetry;
    } {
      return {
        actuateMs: { mean: actuateMsStats.mean, max: actuateMsStats.max },
        tickGapMs: { mean: tickGapMsStats.mean, max: tickGapMsStats.max },
        trajectory: trajectoryPerf(),
      };
    }

    function publishPerf(): void {
      s.telemetry({ perf: perfTelemetry() });
    }

    async function activateSession(scope: ResourceScope): Promise<void> {
      if (!preferencesLoaded && s.state.scan_amp !== mirrorLink.state.scan_amp)
        amplitudeManual = true;
      await loadPreferences();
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
      updateControlDelay(t);
      const [maxL, maxR] = await Promise.all(SIDES.map(side => probeScanMaxRate(side, t.leases[side])));
      if (scope.cancelled) return;
      // Active intrinsic records describe their calibrated sensor frame; legacy
      // records lack ROI origin/binning, so do not mix in current ROI offsets.
      const intrinsic = await Promise.allSettled(
        SIDES.map((side) => loadIntrinsic(t.leases[side].camera)),
      );
      if (scope.cancelled) return;
      reconcileScanProfiles();
      let defaultAmplitude = mirrorLink.state.scan_amp;
      let intrinsicAmplitudeMax = SCAN_AMP_RANGE.max as number;
      const fov = SIDES.map((side, i) => {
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
      for (const side of SIDES) {
        const snap = safeGain(() => snapshotGain(t.leases[side].camera), null);
        if (snap) gainSnapshots[side] = snap;
      }
      scope.defer(() => queueScanOp(restoreGainNow));
      for (const side of SIDES)
        eyeGainRanges[side] = safeGain(() => t.leases[side].camera.gain_range, ZERO_RANGE);
      gainRange = intersectRanges(eyeGainRanges.L, eyeGainRanges.R);
      s.telemetry({ gain_range: gainRange, eye_gain_ranges: { ...eyeGainRanges } });
      const seeds = {
        L: safeGain(() => t.leases.L.camera.gain, undefined),
        R: safeGain(() => t.leases.R.camera.gain, undefined),
      };
      const profiles = structuredClone(s.state.display_profiles);
      for (const side of SIDES) {
        const seed = seeds[s.state.display_synced ? "L" : side];
        if (!validGain(seed)) continue;
        profiles[side].preview_gain ??= seed;
        for (const mode of SCAN_MODES)
          profiles[side].scan_gains[mode] ??= seed;
      }
      setDisplayProfiles(profiles);
      s.setState("gain", profiles.L.preview_gain);
      // A fresh profile using the current gain need not disable auto gain.
      if (SIDES.some(side => validGain(profiles[side].preview_gain) && profiles[side].preview_gain !== seeds[side]))
        await queueScanOp(() => applyProfileGainNow("preview"));
      if (scope.cancelled) return;
      // Save the preview preferences with their requested frequencies before
      // constraining the live profiles to the cameras leased for this session.
      reconcileScanProfiles();
      persistPreferences();
      scanMaxRates = { L: maxL, R: maxR };
      const requested = s.state.scan_profiles;
      if (acceptScanProfiles(requested)) {
        for (const side of SIDES) {
          const applied = s.state.scan_profiles[side];
          if (requested[side] !== applied) {
            ratesBeforeAttachClamp[side] = {
              hz: requested[side].scan_hz,
              periodUs: requested[side].scan_fourier?.periodUs,
              appliedHz: applied.scan_hz,
              appliedPeriodUs: applied.scan_fourier?.periodUs,
            };
          }
        }
      }
      s.telemetry({ scan_max_hz: scanMaxRates });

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
      scope.defer(() => taps.dispose());
      // The center intrinsic undistort pipe — the steering surface (spec
      // §views). The L/R views bind flip ?? rectify ?? raw convert: a frame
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
      // the toggle is already on; the `ring_reader` watch builds/disposes it
      // live. ONE defer, in the same drain position: it stops reading + releases
      // its pipes before the undistort retire and the lease release.
      // Register rollback before either eye can allocate a worker (including
      // a legacy-setting watch during activation).
      scope.defer(() => disposeRingNode());
      // Migrate explicitly carried legacy reader settings once at activation.
      if(s.state.ring_reader && SIDES.every(side=>!s.state.decoder_eyes[side].enabled && s.state.decoder_eyes[side].view === "off"))
        s.setState("decoder_eyes", {L:{...s.state.decoder_eyes.L,enabled:true,view:s.state.ring_view},R:{...s.state.decoder_eyes.R,enabled:true,view:s.state.ring_view}});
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
      syncGains(s.state.tuning);
      // OPTIONAL, default OFF — the same on-demand shape as the ring reader.
      if (s.state.auto_vergence) startVergenceNow();
      scope.defer(() => stopVergenceNow());
      monitor.done("pipes");

      // Capture node (spec §capture). The raw L/R producers are PRE-ACQUIRED
      // here, not per shot: `rawPipes.acquire` on a 0→1 transition advertises
      // the pipe (allocating a CAPTURE_RING_DEPTH × full-depth-frame SHM ring)
      // and runs the native attach, both SYNCHRONOUS on the orchestrator loop
      // that also runs the 1 ms pacer — tens of ms of stall on the loop that
      // also feeds the trajectory pushes and the flip anchors. Pre-acquired, the
      // shot path only bumps a refcount + opens the consumer gate. The
      // producers stay PARKED until that gate opens, so this costs nothing
      // while idle and touches no camera setting (attach subscribes to the
      // existing Arv::Stream).
      for (const side of SIDES) {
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
          externalTelemetry: blinkCodeTelemetry,
          png16: () => SIDES.some(side => decoderKind(side) === "checker"),
          attachments: signal => checkerCollections.collect(SIDES.flatMap(side => {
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
      // The JS position input (spec §actuation): the IDLE center pose. While
      // the trajectory runs the node holds every push and hands the DAC back
      // on stop — and the pacer does not push at all then (`scanActive`). No
      // `from`: the pose is computed in this session, not by a graph node — an
      // edge would synthesize a phantom placeholder in the profiler.
      posInput = controllerNode().openPosition("mirror-link", {
        initial: { left: { ...volts.L }, right: { ...volts.R } },
      });
      scope.defer(() => {
        // (3) After both below: nothing reads the triple any more.
        triple = null;
        s.telemetry({ ready: false });
      });
      scope.defer(() => {
        // (2) The scan is already stopped, so the node has handed the DAC
        // back to this input and the mirror sits at the idle pose; only now
        // stop pushing and terminate the MCU stream (+ disable-iff-we-enabled).
        stopActuation?.();
        stopActuation = null;
        void posInput?.close();
        posInput = null;
      });
      // --- teardown (LIFO — the LAST registered drains FIRST; spec §teardown)
      // Drain order: (1) stop the scan, (2) stop the pacer + close the idle
      // position input, (3) drop the triple — then the earlier registrations
      // (capture, recording, vergence, pipes, leases).
      scope.defer(async () => {
        // (1) FIRST: no queued start may arm or START any more, then stop the
        // scan while the leases and the idle position input are still live —
        // the trajectory closes (the node's `resumeInputs` re-takes the DAC
        // for the idle input, so the mirror returns to the center), the flip
        // pipes retire, the cameras go back to free-run + their pre-scan
        // timing (the restore rides `lease.reconfigure`) — then the gain
        // override (spec §gain). Exception-safe per step: a throwing vergence
        // stop never skips the scan stop, nor a throwing scan stop the gain
        // restore (each failure is reported).
        scanAllowed = false;
        decoderPsfVisible = false;
        for (const side of SIDES) {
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
            stopVergenceNow(); // the loop's workers + pid node go first
          } catch (e) {
            report(
              "mirror-link",
              `vergence stop failed on teardown: ${errorLine(e)}`,
              "warning",
            );
          }
          try {
            await stopScanNow();
          } catch (e) {
            report(
              "mirror-link",
              `scan stop failed on teardown: ${errorLine(e)}`,
              "warning",
            );
          } finally {
            await restoreGainNow();
          }
        });
      });

      scanAllowed = true;
      publishScanGeometry();
      // Idle slews the commanded pose toward the center with the shared
      // first-order smoother (`@lib/slew`); the slew resumes from the last idle
      // pose once a scan stops. The 1 ms tick is kept because its gap IS the
      // stall meter (`perf.tickGapMs`).
      let commanded: SlewPair | null = null;
      let lastPaceAt = 0;
      stopActuation = startPacer(1, () => {
        const tick = now();
        const dt = lastPaceAt > 0 ? tick - lastPaceAt : 1;
        if (lastPaceAt > 0) tickGapMsStats.push(dt);
        lastPaceAt = tick;
        if (!scanActive) {
          const goal = centerVolts();
          commanded = commanded
            ? slewStep(commanded, goal, dt).pose
            : { l: { ...goal.l }, r: { ...goal.r } };
          const p = posInput!.update({ left: commanded.l, right: commanded.r });
          volts.L = p.left;
          volts.R = p.right;
          actuateMsStats.push(lastActuateMs);
        }
        if (tick - lastVoltEmit >= VOLT_TELEMETRY_INTERVAL_MS) {
          lastVoltEmit = tick;
          if (scanActive) {
            probeFlips(tick);
            watchNoOk();
            watchClock();
          }
          // Per-eye markers come from the CENTER pose (shift included), not
          // the instantaneous scan pose — they show where each fovea is aimed.
          // The published `volt` is that same center pose while scanning (the
          // MCU owns the pattern; the path itself is drawn from `scan_path`).
          const c = centerVolts();
          s.telemetry({
            volt: scanActive
              ? { L: { ...c.l }, R: { ...c.r } }
              : { L: volts.L, R: volts.R },
            L_PX: projectPx("L", c.l),
            R_PX: projectPx("R", c.r),
            perf: perfTelemetry(),
          });
          actuateMsStats.resetMax();
          tickGapMsStats.resetMax();
        }
      });

      monitor.done("controller");
      s.telemetry({ ready: true });
      monitor.complete(); // spin-up finished — clear the overlay
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        // After the full drain (leases released, timing restored). Scan intent
        // is session-local — a re-entry starts idle.
        eyeTrim.L = { x: 0, y: 0 };
        eyeTrim.R = { x: 0, y: 0 };
        target = { x: 0, y: 0 };
        targetAngle = { x: 0, y: 0 };
        volts.L = { ...ORIGIN_POS };
        volts.R = { ...ORIGIN_POS };
        activeScan = null;
        resetRunStats();
        gainRange = { min: 0, max: 0 };
        scanMaxRates = null;
        if (ratesBeforeAttachClamp.L || ratesBeforeAttachClamp.R) {
          acceptScanProfiles(scanProfilesForPreferences());
          ratesBeforeAttachClamp = {};
        }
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
          "scan_blocked",
          "scan_blocked_kind",
          "scan_path",
          "scan_path_px",
          "scan_path_closed",
          "scan_zone",
          "scan_zone_px",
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
        // the drawn geometry (the pacer never does — spec §views), which while
        // scanning also restarts the changed lanes (spec §actuation). Verge and Shift
        // ARE the loop's DOF: while engaged a MANUAL write re-seeds that
        // controller (the write-back's own values compare equal and no-op).
        verge() {
          if (
            vergenceEngaged &&
            Math.abs(s.state.verge - verge.value) > DOF_EPS
          )
            verge.value = s.state.verge;
          publishScanGeometry();
        },
        shift() {
          if (
            vergenceEngaged &&
            Math.abs(radians(s.state.shift) - v_shift.value) > DOF_EPS
          )
            v_shift.value = radians(s.state.shift);
          publishScanGeometry();
        },
        baseline(mm) {
          if (typeof mm === "number") verge.setLimits([0, vergeLimit()]);
          publishScanGeometry();
        },
        tuning() {
          syncGains(s.state.tuning);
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
          persistPreferences("auto_vergence_timeout_s");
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
          persistPreferences("scan_amp");
          publishScanGeometry();
        },
        scan_fourier(value) {
          if (value !== null) validateFourierScan(value);
          publishScanGeometry();
          persistPreferences("scan_fourier");
        },
        scan_ratio(v) {
          persistPreferences("scan_ratio");
          const r = Number.isFinite(v)
            ? Math.min(Math.max(v, SCAN_RATIO_RANGE.min), SCAN_RATIO_RANGE.max)
            : SCAN_RATIO_RANGE.max;
          if (r !== v) s.setState("scan_ratio", r);
          publishScanGeometry();
        },
        scan_axis_deg(v) {
          persistPreferences("scan_axis_deg");
          const d = normalizeAxisDeg(v);
          if (d !== v) s.setState("scan_axis_deg", d);
          publishScanGeometry();
        },
        // Exposure windows (spec §exposure-windows). `tri_window_sync` keeps
        // the falling window a MIRROR of the rising one: every rising write is
        // copied over, a falling write while synced snaps back, and turning
        // sync on copies rise → fall once.
        scan_window(v) {
          persistPreferences("scan_window");
          const w = windowFrom(v);
          if (!sameWindow(w, v)) s.setState("scan_window", w);
          publishScanGeometry();
        },
        tri_rise_share(value) {
          const normalized = normalizeScanProfile(s.state, scanProfileFromState(s.state));
          for (const key of ['tri_rise_share', 'tri_trigger_rise', 'tri_trigger_fall'] as const)
            s.setState(key, normalized[key]);
          persistPreferences('tri_rise_share');
          publishScanGeometry();
        },
        tri_trigger_rise(value) {
          if (!value && !s.state.tri_trigger_fall) {
            s.setState('tri_trigger_rise', true);
            report('mirror-link', 'At least one triangle exposure trigger must stay enabled', 'warning');
          }
          const normalized = normalizeScanProfile(s.state, scanProfileFromState(s.state));
          s.setState('tri_trigger_rise', normalized.tri_trigger_rise);
          s.setState('tri_trigger_fall', normalized.tri_trigger_fall);
          persistPreferences('tri_trigger_rise');
          publishScanGeometry();
        },
        tri_trigger_fall(value) {
          if (!value && !s.state.tri_trigger_rise) {
            s.setState('tri_trigger_fall', true);
            report('mirror-link', 'At least one triangle exposure trigger must stay enabled', 'warning');
          }
          const normalized = normalizeScanProfile(s.state, scanProfileFromState(s.state));
          s.setState('tri_trigger_rise', normalized.tri_trigger_rise);
          s.setState('tri_trigger_fall', normalized.tri_trigger_fall);
          persistPreferences('tri_trigger_fall');
          publishScanGeometry();
        },
        tri_window_rise(v) {
          persistPreferences("tri_window_rise");
          const w = windowFrom(v);
          if (!sameWindow(w, v)) s.setState("tri_window_rise", w);
          if (
            s.state.tri_window_sync &&
            !sameWindow(w, s.state.tri_window_fall)
          )
            s.setState("tri_window_fall", [w[0], w[1]]);
          publishScanGeometry();
        },
        tri_window_fall(v) {
          persistPreferences("tri_window_fall");
          const rise = s.state.tri_window_rise;
          if (s.state.tri_window_sync) {
            if (!sameWindow(rise, v))
              s.setState("tri_window_fall", [rise[0], rise[1]]);
          } else {
            const w = windowFrom(v);
            if (!sameWindow(w, v)) s.setState("tri_window_fall", w);
          }
          publishScanGeometry();
        },
        saw_window(v) {
          persistPreferences("saw_window");
          const w = windowFrom(v);
          if (!sameWindow(w, v)) s.setState("saw_window", w);
          publishScanGeometry();
        },
        tri_window_sync(on) {
          persistPreferences("tri_window_sync");
          const rise = s.state.tri_window_rise;
          if (on && !sameWindow(rise, s.state.tri_window_fall))
            s.setState("tri_window_fall", [rise[0], rise[1]]);
          if (on) {
            const riseDelay = normalizeExposureDelayUs(s.state.tri_exposure_delay_us[0]);
            s.setState('tri_exposure_delay_us', [riseDelay, riseDelay]);
          }
          publishScanGeometry();
        },
        tri_exposure_delay_us(value) {
          const rise = normalizeExposureDelayUs(value?.[0]);
          const fall = s.state.tri_window_sync ? rise : normalizeExposureDelayUs(value?.[1]);
          s.setState('tri_exposure_delay_us', [rise, fall]);
          persistPreferences('tri_exposure_delay_us');
          publishScanGeometry();
        },
        // Shared epoch: keep all exposure windows on the same mirror path.
        scan_exposure_delay_us(v) {
          const delay = normalizeExposureDelayUs(v);
          if (delay !== v) s.setState("scan_exposure_delay_us", delay);
          persistPreferences("scan_exposure_delay_us");
          publishScanGeometry();
        },
        scan_phase(v) {
          const p = normalizeScanPhase(v);
          if (p !== v) s.setState("scan_phase", p);
          persistPreferences("scan_phase");
          if (reconcileScanProfiles()) persistPreferences("scan_profiles");
          scheduleReplace();
        },
        snake_lock() { void queueScanOp(async () => syncPhaseWorkers()); },
        scan_synced(synced) {
          syncScanProfiles(synced, "L");
        },
        snake_control_delay_us() { publishScanGeometry(); persistPreferences("snake_control_delay_us"); },
        saw_control_delay_us() { publishScanGeometry(); persistPreferences("saw_control_delay_us"); },
        alternating() { publishScanGeometry(); persistPreferences("alternating"); },
        zigzag_period_us(value) {
          const period = scanProfileFromState(s.state).zigzag_period_us;
          if (value !== period) s.setState("zigzag_period_us", period);
        },
        zigzag_row_duration_us() { publishScanGeometry(); persistPreferences("zigzag_row_duration_us"); },
        zigzag_row_blank_us() { publishScanGeometry(); persistPreferences("zigzag_row_blank_us"); },
        zigzag_flyback_blank_us() { publishScanGeometry(); persistPreferences("zigzag_flyback_blank_us"); },
        zigzag_batch_rows() { publishScanGeometry(); persistPreferences("zigzag_batch_rows"); },
        zigzag_ambient() { publishScanGeometry(); persistPreferences("zigzag_ambient"); },
        zigzag_rows() { publishScanGeometry(); persistPreferences("zigzag_rows"); },
        zigzag_amp_x() { editSharedZigzagAmplitude("zigzag_amp_x"); },
        zigzag_amp_y() { editSharedZigzagAmplitude("zigzag_amp_y"); },
        zigzag_row_phase() { publishScanGeometry(); persistPreferences("zigzag_row_phase"); },
        zigzag_phase() { publishScanGeometry(); persistPreferences("zigzag_phase"); },
        scan_profiles(profiles) {
          for (const side of SIDES) {
            for (const key of ZIGZAG_AMPLITUDE_KEYS) {
              if (validGain(profiles?.[side]?.[key]) && profiles[side][key] !== profileZigzagAmplitudes[side][key])
                zigzagAmplitudeManual[side][key] = true;
            }
          }
          if (s.state.scan_synced) zigzagAmplitudeManual.R = { ...zigzagAmplitudeManual.L };
          if (SIDES.some(side => profiles?.[side]?.scan_amp !== profileAmplitudes[side])) amplitudeManual = true;
          for (const side of SIDES) {
            const profile = profiles?.[side];
            const shape = profile?.scan_fourier;
            if (shape != null) validateFourierScan(shape);
          }
          const fallback = scanProfileFromState(s.state);
          const normalized = {
            L: normalizeScanProfile(profiles?.L, { ...fallback, ...previousZigzagTiming.L }),
            R: normalizeScanProfile(profiles?.R, { ...fallback, ...previousZigzagTiming.R }),
          };
          for (const side of SIDES)
            if (!isScanMode(normalized[side].scan_mode)) normalized[side].scan_mode = "ellipse";
          if (s.state.scan_synced) normalized.R = scanProfileFromState(normalized.L);
          acceptScanProfiles(normalized);
          persistPreferences();
          publishScanGeometry();
        },
        scan_hz(v) {
          delete ratesBeforeAttachClamp.L;
          if (s.state.scan_synced) delete ratesBeforeAttachClamp.R;
          const hz = scanProfileFromState(s.state).scan_hz;
          if (hz !== v) s.setState("scan_hz", hz);
          publishScanGeometry();
          persistPreferences("scan_hz");
        },
        scan_mode(m) {
          if (!isScanMode(m)) s.setState("scan_mode", "ellipse");
          persistPreferences("scan_mode");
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
        scan_invert() {
          persistPreferences("scan_invert");
          publishScanGeometry();
        },
        // Strips are built only while a histogram stage is on screen.
        ring_view(view) {
          s.setState("decoder_eyes", {L:{...s.state.decoder_eyes.L,view},R:{...s.state.decoder_eyes.R,view}});
          pushRingEnabled();
        },
        decoder_eyes() {
          persistPreferences("linear_algorithms");
          syncDecoderNode();
        },
        // The reader node exists only while the toggle is on (spec §reader).
        // Both directions are idempotent; without a triple neither does
        // anything (activation builds it from the state).
        ring_reader(on) {
          s.setState("decoder_eyes", {
            L: { ...s.state.decoder_eyes.L, enabled: on, ...(on ? { kind: "pixels" } : {}) },
            R: { ...s.state.decoder_eyes.R, enabled: on, ...(on ? { kind: "pixels" } : {}) },
          });
          syncDecoderNode();
        },
        // Rectification (spec §views): on the scan ops' chain, since it moves
        // the flip bricks. Both directions idempotent, no-ops without a triple
        // (activation builds it from the state).
        rectify(value) { patchDisplay("L", { rectify: value }); },
      },
      commands: {
        async inspectDecoder({ requests }) {
          if (!scanAllowed) return {};
          const frozen = SIDES.flatMap(side => {
            const request = requests[side];
            return request ? [[side, freezeInspection(side, request)] as const] : [];
          });
          const external = frozen.length ? captureTelemetryResource(blinkCodeTelemetry, "inspection") : undefined;
          const result: Partial<Record<Side, number>> = {};
          for (const [side, inspection] of frozen) {
            inspections[side] = { frame: inspection, external };
            result[side] = inspectionIds[side] = inspection.id;
          }
          if (frozen.length) s.telemetry({ decoder_inspection: { ...inspectionIds } });
          return result;
        },
        async getDecoderInspection({ side, id }) {
          if (!SIDES.includes(side)) return null;
          const inspection = inspections[side]?.frame;
          return inspection?.id === id ? inspection : null;
        },
        async saveDecoderInspection({ side, id, path, selectedCell }) {
          const frozen = SIDES.includes(side) ? inspections[side] : undefined;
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
            const external = await frozen?.external;
            await writeFile(json, JSON.stringify({
              schema: "foveacam.decoder-inspection.v1",
              side, source, channels, ...info,
              selectedCell: selection,
              ...(inspection.kind === "checker" ? encoding : { png_bit_depth: 8 }),
              inversion_applied_to_samples: false,
              ...(external ? { externalTelemetry: external.snapshot } : {}),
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
          if (visible === decoderPsfVisible) return;
          decoderPsfVisible = visible;
          pushRingEnabled();
        },
        async setDecoderPsfFocus({ side, selectedCell, requestId }) {
          if (!SIDES.includes(side)) return;
          if (selectedCell && (!Number.isInteger(selectedCell.row) || !Number.isInteger(selectedCell.column))) return;
          if (requestId !== undefined && !Number.isSafeInteger(requestId)) return;
          const current = psfFocus[side];
          if (current?.requestId === requestId && samePsfSelection(current?.selectedCell ?? null, selectedCell)) return;
          psfFocus[side] = selectedCell ? { selectedCell, requestId } : null;
          const node = decoderNodes[side];
          if (decoderPsfVisible && node?.kind === "checker") node.worker.sendParams({ psfFocus: { ...psfFocus } });
        },
        async setCheckerCapture({ side, armed, count }) {
          if (!SIDES.includes(side)) throw new Error("Unknown checker eye");
          const current = s.state.checker_capture[side];
          if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > MAX_CHECKER_SAMPLES))
            throw new Error(`Checker sample count must be 1–${MAX_CHECKER_SAMPLES}`);
          if (armed !== undefined && typeof armed !== "boolean") throw new Error("Invalid checker capture setting");
          s.setState("checker_capture", {
            ...s.state.checker_capture,
            [side]: { armed: armed ?? current.armed, count: count ?? current.count },
          });
          persistPreferences("checker_capture");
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
          persistPreferences("display_synced");
          void queueScanOp(() => applyProfileGainNow());
        },
        async setScanLinked({ linked, source }) {
          if (source !== "L" && source !== "R") throw new Error("Unknown scan eye");
          if (linked === s.state.scan_synced) return;
          s.setState("scan_synced", linked);
          syncScanProfiles(linked, source);
        },
        async resetZigzagAmplitude({ side, axis }) {
          if (!SIDES.includes(side)) throw new Error("Unknown scan eye");
          if (axis !== 0 && axis !== 1) throw new Error("Unknown Zigzag axis");
          const key = ZIGZAG_AMPLITUDE_KEYS[axis];
          if (s.state.scan_synced) {
            zigzagAmplitudeManual.L[key] = false;
            zigzagAmplitudeManual.R[key] = false;
          } else zigzagAmplitudeManual[side][key] = false;
          acceptScanProfiles(withZigzagDefaults(s.state.scan_profiles, s.state.scan_synced));
          persistPreferences();
          publishScanGeometry();
        },
        async setFourierScan({ shape, side = "L" }) {
          if (side !== "L" && side !== "R") throw new Error("Unknown scan eye");
          if (shape !== null) validateFourierScan(shape);
          delete ratesBeforeAttachClamp[side];
          const profiles = structuredClone(s.state.scan_profiles);
          profiles[side].scan_fourier = structuredClone(shape);
          if (s.state.scan_synced) {
            ratesBeforeAttachClamp = {};
            profiles.L.scan_fourier = structuredClone(shape);
            profiles.R.scan_fourier = structuredClone(shape);
          }
          acceptScanProfiles(profiles);
          persistPreferences();
          publishScanGeometry();
        },
        async steerEye({ side, pos }) {
          if (!triple || (side !== "L" && side !== "R")) return;
          if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
          targetingEpoch++;
          stopVergenceNow();
          const current = centerAngles()[side === "L" ? "l" : "r"];
          const desired = triple.conv.V2A[side](clampVolt(pos));
          eyeTrim[side] = {
            x: eyeTrim[side].x + desired.x - current.x,
            y: eyeTrim[side].y + desired.y - current.y,
          };
          publishScanGeometry();
        },
        async steer(px) {
          targetingEpoch++;
          setTargetFromPixel(px);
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
          // On the scan ops' FIFO chain: engaging must not interleave with a
          // start/stop that is re-arming the same leases.
          let ok = false;
          await queueScanOp(async () => {
            ok = startVergenceNow();
            if (!ok)
              report(
                "mirror-link",
                `auto vergence refused: ${vergenceBlocked ?? "not ready"}`,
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
        async startScan() {
          targetingEpoch++;
          clearAutomaticVergenceDeadline();
          if (scanActive) return true;
          startsPending++;
          let ok = false;
          try {
            await queueScanOp(async () => {
              if (vergenceOwner === "automatic") stopVergenceNow();
              ok = await startScanNow();
            });
          } finally {
            startsPending--;
          }
          return ok;
        },
        async stopScan() {
          // The request is visible to a start/restart ALREADY in flight (it
          // must not send its START); it clears when this stop op runs, so a
          // start commanded after it proceeds normally.
          stopsPending++;
          await queueScanOp(async () => {
            stopsPending--;
            await stopScanNow();
          });
          publishScanBlocked(null);
        },
        // Capture — forwarded to the shared helper (its guards live inside).
        async quickCapture({ path, preview }) {
          if (!captureHelper) throw new Error("Capture not ready");
          return captureHelper.quickCapture(path, preview);
        },
        async captureShot({ tag }) {
          if (!captureHelper) throw new Error("Capture not ready");
          await captureHelper.captureShot(tag);
        },
        async stagePreviewCapture(snapshot) {
          if (!captureHelper) throw new Error("Capture not ready");
          await captureHelper.stagePreviewCapture(snapshot);
        },
        async getCapturePreview({ resource, index }) {
          return captureHelper
            ? captureHelper.getPreview(resource, index)
            : null;
        },
        async saveCapture({ path, format }) {
          await captureHelper?.save(path, format);
        },
        async discardCapture() {
          await captureHelper?.discard();
        },
        async startRecording({ path }) {
          // Exclusivity (spec §capture): no recording while a capture shot
          // holds the shared raw pipes.
          if (captureHelper?.capturing) return false;
          return recording.start(path);
        },
        async stopRecording() {
          await recording.stop();
        },
      },
      busy() {
        if (captureHelper?.capturing || captureHelper?.saving) return "capture in progress";
        if (recording.active) return "recording in progress";
        return null;
      },
    };
  });
  return Object.assign(session, { closeCheckerCollections });
}
