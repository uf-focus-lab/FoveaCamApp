// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What a capture, a checker set and a frozen decoder frame say about the scan they were taken in.
// spec: docs/spec/application/mirror-link.md#parts

import type { Serializable } from "@lib/orchestrator/protocol";
import type { DecoderInspection, DecoderInspectionRequest } from "@lib/decoder-inspection";
import { captureJsonReplacer } from "@lib/capture-preview";
import { type Eye } from "@lib/eyes";
import { usToNs } from "@lib/util/time";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { geometryOf } from "@orchestrator/camera-geometry";
import { rawTripleShot } from "@orchestrator/capture-helper";
import type { CaptureShot } from "@orchestrator/capture-node";
import { declaredOutput } from "@orchestrator/graph";
import { motionNode } from "@orchestrator/motion-node";
import type { ServerSession } from "@orchestrator/runtime";
import { hostNowNs } from "@orchestrator/time-align";
import type { CheckerCollectionSource } from "./checker-collections";
import type { mirrorLink, ScanMode, ScanTelemetry } from "./contract";
import type { Decoders } from "./decoders";
import type { EyeRun } from "./eye-run";
import { safeGain } from "./gain";
import type { Pose } from "./pose";
import { zigzagMetadata } from "./raster-timing";
import { scanScope } from "./scan-program";
import type { ScanSettings } from "./scan-settings";

/** Allowance for the spread of frame timestamps around the exposure end. */
const FRAME_STAMP_MARGIN_NS = 500_000n;

export interface RecordContextDeps {
  s: ServerSession<typeof mirrorLink>;
  pose: Pose;
  decoders: Decoders;
  settings: Pick<ScanSettings, "patternParams" | "scanMode">;
  triple(): CalibratedTriple | null;
  run(): { id: number; eyes: Record<Eye, EyeRun> } | null;
  scanActive(): boolean;
  scanAllowed(): boolean;
  /** The published readouts of the running scan. */
  readouts(): { scan: ScanTelemetry | null; eyes: Record<Eye, ScanTelemetry | null> };
  lock(side: Eye): { offsetNs: number; feedback: (typeof mirrorLink)["telemetry"]["snake_feedback"][Eye] };
  lastRecord(side: Eye): object | undefined;
  intrinsic(side: Eye): unknown;
  isRectified(side: Eye): boolean;
  /** The homography the eye's view was last warped with. */
  warp(side: Eye): Float64Array | undefined;
  gainFor(mode: ScanMode, side: Eye): number | null;
  /** The verge and shift the eyes stand on, not what they were asked for. */
  vergenceStanding(): { verge: number; shift: number };
}

export function createRecordContext(deps: RecordContextDeps) {
  const {
    s, pose, decoders, triple, run, scanActive, scanAllowed, readouts, lock, lastRecord,
    intrinsic, isRectified, warp, gainFor, vergenceStanding,
  } = deps;
  const { centerAngles, standingAngles, standingVolts, heldDof, eyeTrim } = pose;
  const { scanMode, patternParams } = deps.settings;
  const { decoderNodes, checker, checkerContext, ring, checkerActive, checkerSignature, linearDecoderAxes } = decoders;

  function checkerCollectionSource(side: Eye): CheckerCollectionSource | null {
    const { armed, count } = s.state.checker_capture[side];
    if (!armed) return null;
    const t = triple();
    const node = decoderNodes[side];
    const context = checkerContext[side];
    const current = run();
    const eye = current?.eyes[side];
    if (!t || !scanAllowed() || !checkerActive(side) || node?.kind !== "checker" || !context || !current || !eye)
      return null;
    const settingsSignature = () => JSON.stringify({
      scan: s.state.scan_profiles[side],
      display: s.state.display_profiles[side],
      pose: centerAngles(),
      target: pose.targetAngle,
      trim: eyeTrim[side],
    });
    const settings = settingsSignature();
    const H = warp(side);
    const calibrations = intrinsic(side);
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
          rectified: isRectified(side),
          preview_inverted: s.state.display_profiles[side].output_invert,
          inversion_applied_to_samples: false,
        },
        pipe: node.pipeId,
        epoch: node.pipeEpoch,
        pixel_format: declaredOutput(node.pipeId).pixelFormat,
        checker_intensity: "max(R, G, B)",
        serial: t.leases[side].camera.serial,
        sensor_pixel_format: geometryOf(t.leases[side].camera).pixel_format,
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
        rectification_homography: H ? Array.from(H) : null,
        nominal_raw_to_rectified: Array.from(t.conv.A2H[side](nominalAngle) as unknown as Float64Array),
        fovea_intrinsic: calibrations,
        wide_intrinsic: t.undistort?.calibration ?? null,
        measured_magnification: t.magnification[side],
      },
      scan: {
        ...eyeProgramMetadata(side),
        nominal_pose: { angle_rad: nominalAngle },
        optical_axis_hints: linearDecoderAxes(side, node.input) ?? null,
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
      current: () => scanAllowed() && triple() === t && decoderNodes[side] === node &&
        checkerContext[side] === context && checkerSignature(side) === context.signature &&
        run() === current && current.eyes[side].revision === revision && settingsSignature() === settings,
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


  /** One eye's running program: what the kernel plays, its phase anchor,
   *  its exposures and the last exposure record. */
  function eyeProgramMetadata(side: Eye): Record<string, Serializable> {
    const current = run();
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
      batches: eye.applied.batches,
      valid_fraction: eye.applied.validFraction,
      phase_reference_ns: current.eyes[side].referenceNs.toString(),
      phase_anchor_ns: eye.anchorNs.toString(),
      optical_lock_offset_ns: lock(side).offsetNs,
      optical_lock: lock(side).feedback,
      timing: structuredClone(eye.timing) as unknown as Serializable,
      last_exposure: (lastRecord(side) ?? null) as Serializable,
    };
  }

  /** The scan + reader context an offline decode needs next to the pixels. */
  function mirrorLinkMeta(): Serializable {
    const lapsOf = (eye: 0 | 1) => motionNode().probe()?.lanes[eye].program.laps ?? null;
    const t = triple();
    const A = t ? standingAngles() : null;
    const V = t ? standingVolts() : null;
    const g = patternParams();
    const { verge, shift } = vergenceStanding();
    return {
      scan: readouts().scan,
      scan_synced: s.state.scan_synced,
      scan_eyes: readouts().eyes,
      scan_programs: run() ? { L: eyeProgramMetadata("L"), R: eyeProgramMetadata("R") } : null,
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
      requested_aiming_context: { target_angle: { ...pose.targetAngle }, held_dof: structuredClone(heldDof()),
        baseline_mm: s.state.baseline, eye_trim_rad: structuredClone(eyeTrim) },
      shift,
      "shift.unit": "degree",
      verge,
      baseline: s.state.baseline,
      "baseline.unit": "millimeter",
      target_angle: { x: pose.targetAngle.x, y: pose.targetAngle.y },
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
    const lease = triple()?.leases[side];
    const H = warp(side);
    const eye = scanActive() ? run()?.eyes[side] : undefined;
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
        run_id: run()!.id,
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
        triple_config_path: triple()?.configPath,
        fovea_intrinsic: intrinsic(side),
        rectification_homography: H && Array.from(H),
      },
      camera: lease ? {
        serial: lease.camera.serial,
        sensor_pixel_format: geometryOf(lease.camera).pixel_format,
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
    const t = triple()!, from = hostNowNs();
    const after = (startNs: bigint, exposureUs: number) => startNs + usToNs(exposureUs) + FRAME_STAMP_MARGIN_NS;
    const free = (camera: CalibratedTriple["leases"][Eye]["camera"]) => after(from, safeGain(() => camera.exposure, 0));
    const eye = (side: Eye) => {
      const flying = run()?.eyes[side];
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
    const und = triple()?.undistort;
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

  return { checkerCollectionSource, freezeInspection, captureSnapshot };
}
