// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Pure camera helpers shared by the renderer (`@lib/camera`) and the
// orchestrator (camera-owning sessions). Dependency-free (only a `Camera`
// *type* import) so it loads in any process — no Vue, Store, or DOM.

import type { Camera } from "core/Aravis";
import type { Point2d, Point3d } from "core/Geometry";

export const ROLE = {
  L: "Left Fovea",
  C: "Center Wide",
  R: "Right Fovea",
};

// L/C/R role colors. This is the source of truth for JS consumers; it stays a
// plain constant (no CSS-var read) because it also loads in the DOM-less
// orchestrator process. The CSS tokens `--role-l/-c/-r` in `src/tokens.css`
// MIRROR these values — keep the two in lockstep.
export const THEME = {
  L: "cyan",
  C: "orange",
  R: "greenyellow",
};

export type Triple<TL = any, TC = TL, TR = TL> = {
  L: TL;
  C: TC;
  R: TR;
};

export type Role = keyof Triple;

export type Range = { min: number; max: number };
export type AutoMode = "Off" | "Once" | "Continuous";

// ---- Tunable camera controls ----------------------------------------------
// One declarative schema for the frame-rate / exposure / gain / black-level
// family, which otherwise repeats across the manage-cameras wire type
// (`CameraView`), the 1 Hz read snapshot, the reset defaults, and the UI.
// Every consumer derives its per-control fields from here so the family can't
// drift (a bug class: a new sub-field wired into three of four places).
//
// Field-key names ARE the native `Camera` getter/setter keys AND the
// `CameraView` field names — one identifier, no mapping table. Fields absent
// on a control (frame rate has an enable toggle, not an auto mode; only black
// level has both an availability probe and an auto probe) are simply omitted.

export interface CameraControl {
  /** Value getter/setter key (also the `CameraView` value field). */
  key: string;
  label: string;
  units: string;
  /** Field gating whether the control is exposed (its fieldset `v-if`). */
  availableKey: string;
  /** `{min,max}` range field. */
  rangeKey: string;
  /** Auto-mode field (exposure/gain/black level); omitted for frame rate. */
  autoKey?: string;
  /** Extra gate for the auto mode (black level only). */
  autoAvailableKey?: string;
  /** Manual-enable toggle (frame rate only — it has no auto mode). */
  enableKey?: string;
  /** Formats the raw value for the readout — schema-owned so every consumer
   *  renders it identically. */
  format: (v: number) => string;
}

export const CAMERA_CONTROLS: readonly CameraControl[] = [
  {
    key: "frame_rate",
    label: "Frame Rate",
    units: "Hz",
    availableKey: "frame_rate_available",
    rangeKey: "frame_rate_range",
    enableKey: "frame_rate_enable",
    format: (v) => `${v.toFixed(2)} Hz`,
  },
  {
    key: "exposure",
    label: "Exposure",
    units: "ms",
    availableKey: "exposure_auto_available",
    rangeKey: "exposure_range",
    autoKey: "exposure_auto",
    format: (v) => `${(v / 1000).toFixed(2)} ms`,
  },
  {
    key: "gain",
    label: "Gain",
    units: "dB",
    availableKey: "gain_auto_available",
    rangeKey: "gain_range",
    autoKey: "gain_auto",
    format: (v) => `${v.toFixed(2)} dB`,
  },
  {
    key: "black_level",
    label: "Black Level",
    units: "dB",
    availableKey: "black_level_available",
    rangeKey: "black_level_range",
    autoKey: "black_level_auto",
    autoAvailableKey: "black_level_auto_available",
    format: (v) => `${v.toFixed(2)} dB`,
  },
];

/** The control-family half of `CameraView` — kept here (the pure, both-process
 *  home) so `readControlFields` produces exactly it; the manage-cameras contract
 *  keeps its own flat `CameraView` (a `type` literal, for `Serializable`) with a
 *  compile-time drift guard against this. A `type` (not `interface`) so it gets
 *  an implicit index signature where callers need one. */
export type CameraControlsView = {
  frame_rate_available: boolean;
  frame_rate_enable: boolean;
  frame_rate: number;
  frame_rate_range: Range;
  exposure_auto_available: boolean;
  exposure_auto: AutoMode;
  exposure: number;
  exposure_range: Range;
  gain_auto_available: boolean;
  gain_auto: AutoMode;
  gain: number;
  gain_range: Range;
  black_level_available: boolean;
  black_level_auto_available: boolean;
  black_level_auto: AutoMode;
  black_level: number;
  black_level_range: Range;
}

const ZERO_RANGE: Range = { min: 0, max: 0 };

// ---- Fovea-pair linked config ----------------------------------------------
// When two cameras hold roles L and R, manage-cameras edits them as ONE
// "Fovea Pair" group. Pair values persist into BOTH cameras' existing config
// docs (no new store doc — calibration and every other config reader keep
// working unchanged).

/** Controls the pair edits as one panel: everything EXCEPT frame rate —
 *  per-camera `frame_rate` is meaningless for the hardware-triggered foveas
 *  (the trigger cadence derives from exposure; see `pairTriggerBudget`). */
export const PAIR_LINKED_CONTROLS: readonly CameraControl[] =
  CAMERA_CONTROLS.filter((c) => c.key !== "frame_rate");

/** Tolerance of a control but exposure and gain, as a fraction of its range span (cameras
 *  quantize writes, so exact equality would flag matched pairs as divergent). */
export const PAIR_EPS_SPAN = 0.005;

/** How two cameras differ in one control: in who sets it, or in a value that the operator set in
 *  both. An exposure is compared by ratio (1 %), for its range spans seven decades; gain within 0.1 dB. */
export function controlDifference(key: string, a: Setting, b: Setting, span = 0): "mode" | "value" | null {
  const mode = a.auto ?? "Off";
  if (mode !== (b.auto ?? "Off")) return "mode";
  if (mode !== "Off") return null;
  const tolerance = key === "exposure" ? 0.01 * Math.max(a.value, b.value) : key === "gain" ? 0.1 : span * PAIR_EPS_SPAN;
  return Math.abs(a.value - b.value) > tolerance ? "value" : null;
}
type Setting = { value: number; auto?: AutoMode | null };

/** The pair-comparable half of a camera snapshot (structurally satisfied by
 *  the manage-cameras wire `CameraView`). */
export type PairSideView = CameraControlsView & { pixel_format: string };

/**
 * Divergent pair-linked keys between the L and R snapshots — non-empty gates
 * the pair panel behind the explicit unify prompt (never silently overwrite
 * either side). Rules:
 * - `pixel_format` and each auto mode compare exactly;
 * - a control's VALUE counts only when both sides hold it manually (`Off`) —
 *   under an auto mode the camera meters it live, which is not a config
 *   divergence — and only past the tolerance of `controlDifference`;
 * - controls unavailable on either side are skipped (nothing to link).
 */
export function pairDivergence(left: PairSideView, right: PairSideView): string[] {
  const l = left as Record<string, any>;
  const r = right as Record<string, any>;
  const diffs: string[] = [];
  if (left.pixel_format !== right.pixel_format) diffs.push("pixel_format");
  for (const ctrl of PAIR_LINKED_CONTROLS) {
    if (!l[ctrl.availableKey] || !r[ctrl.availableKey]) continue;
    const spanOf = (range?: Range) => (range ? range.max - range.min : 0);
    const span = Math.max(spanOf(l[ctrl.rangeKey]), spanOf(r[ctrl.rangeKey]));
    const setting = (side: Record<string, any>): Setting => ({ value: side[ctrl.key], auto: ctrl.autoKey && side[ctrl.autoKey] });
    const difference = controlDifference(ctrl.key, setting(l), setting(r), span);
    if (difference) diffs.push(difference === "mode" ? ctrl.autoKey! : ctrl.key);
  }
  return diffs;
}

/** Differences that are set right with a pair control of the page, which waits for a choice of
 *  side. Exposure and gain are set per tile, so a difference in them blocks nothing. */
export const blocksPair = (key: string): boolean => !/^(exposure|gain)(_auto)?$/.test(key);

// ---- Fovea-pair trigger budget ----------------------------------------------
//
// AUTHORITY: the cameras' EXPOSURE CONFIG is authoritative and
// the trigger pulse DERIVES from it — `pulseUs` covers the slower eye's
// exposure. FLIP POINT: to make the trigger width authoritative instead,
// invert exactly this function (take `pulseUs` as the input and return the
// exposure to program into both cameras).

/** Allow for trigger dispatch and the unreported camera timing tail. */
export const TRIGGER_FRAME_MARGIN_US = 500;

export type PairTriggerBudgetInput = {
  exposureUsL: number;
  exposureUsR: number;
  settleUs?: number;
  /** Maximum acquisition rate at the current settings. */
  maxRateHzL?: number;
  maxRateHzR?: number;
  /** Enabled acquisition rate cap, if any. */
  rateCapHzL?: number;
  rateCapHzR?: number;
  /** Sensor readout, if known. Otherwise use the reported frame period. */
  readoutUsL?: number;
  readoutUsR?: number;
  /** True only when FrameStart readback confirms TriggerOverlap = ReadOut. */
  overlapL?: boolean;
  overlapR?: boolean;
};

export type PairTriggerBudget = {
  /** Trigger pulse width in µs. */
  pulseUs: number;
  /** Minimum interval between capture requests, including mirror settle. */
  minIntervalMs: number;
  /** Readout hold after both camera exposures have ended. */
  postExposureMs: number;
  maxRateHz: number;
};

export function pairTriggerBudget(input: PairTriggerBudgetInput): PairTriggerBudget {
  const positive = (v: number | undefined) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  const periodUs = (rate: number | undefined) => {
    const hz = positive(rate);
    return hz > 0 ? 1e6 / hz : 0;
  };
  const periodL = periodUs(input.maxRateHzL);
  const periodR = periodUs(input.maxRateHzR);
  const readoutL = positive(input.readoutUsL) || periodL;
  const readoutR = positive(input.readoutUsR) || periodR;
  const readoutHoldUs = Math.max(input.overlapL ? 0 : readoutL, input.overlapR ? 0 : readoutR);
  const exposureUs = Math.max(positive(input.exposureUsL), positive(input.exposureUsR));
  const frameUs = Math.max(
    exposureUs + readoutHoldUs,
    readoutL,
    readoutR,
    periodL,
    periodR,
    periodUs(input.rateCapHzL),
    periodUs(input.rateCapHzR),
  );
  const intervalUs = positive(input.settleUs) + frameUs + TRIGGER_FRAME_MARGIN_US;
  return {
    pulseUs: Math.round(exposureUs),
    minIntervalMs: intervalUs / 1000,
    postExposureMs: readoutHoldUs > 0 ? (readoutHoldUs + TRIGGER_FRAME_MARGIN_US) / 1000 : 0,
    maxRateHz: 1e6 / intervalUs,
  };
}

/**
 * Read every control's snapshot fields off a live camera through the caller's
 * throw-guard (`safe`), preserving the exact per-field fallbacks the 1 Hz poll
 * relies on: a camera can be force-released mid-poll, and an
 * unguarded read on a released `CoreObject` throws — uncaught in `setInterval`
 * it would crash the orchestrator. The reader is injected so this stays pure
 * (no `core` import) and unit-testable with a fake camera.
 */
export function readControlFields(
  camera: Record<string, any>,
  safe: <T>(get: () => T, fallback: T) => T,
): CameraControlsView {
  const out: Record<string, unknown> = {};
  for (const ctrl of CAMERA_CONTROLS)
    Object.assign(out, readControlGroup(ctrl, camera, safe));
  return out as unknown as CameraControlsView;
}

function readControlGroup(
  ctrl: CameraControl,
  camera: Record<string, any>,
  safe: <T>(get: () => T, fallback: T) => T,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  out[ctrl.key] = safe(() => camera[ctrl.key] as number, 0);
  out[ctrl.rangeKey] = safe(() => camera[ctrl.rangeKey] as Range, ZERO_RANGE);
  out[ctrl.availableKey] = safe(() => camera[ctrl.availableKey] as boolean, false);
  if (ctrl.autoKey) out[ctrl.autoKey] = safe(() => camera[ctrl.autoKey!] as AutoMode, "Off");
  if (ctrl.autoAvailableKey)
    out[ctrl.autoAvailableKey] = safe(() => camera[ctrl.autoAvailableKey!] as boolean, false);
  if (ctrl.enableKey) out[ctrl.enableKey] = safe(() => camera[ctrl.enableKey!] as boolean, false);
  return out;
}

/**
 * Targeted read-back after a single-control write: re-read ONLY the field
 * family of the control that owns `key` (any of its value/range/auto/enable/
 * availability keys), so the achieved value and related readouts refresh
 * without a full every-camera snapshot. Same injected-`safe` guard semantics
 * as `readControlFields`. Returns `undefined` for keys outside the schema —
 * the caller falls back to a full snapshot.
 */
export function readControlPatch(
  camera: Record<string, any>,
  key: string,
  safe: <T>(get: () => T, fallback: T) => T,
): Partial<CameraControlsView> | undefined {
  const ctrl = CAMERA_CONTROLS.find(
    (c) =>
      key === c.key ||
      key === c.rangeKey ||
      key === c.availableKey ||
      key === c.autoKey ||
      key === c.autoAvailableKey ||
      key === c.enableKey,
  );
  return ctrl && (readControlGroup(ctrl, camera, safe) as Partial<CameraControlsView>);
}

export function describeCamera(camera: Camera | Empty) {
  if (!camera) return "Camera Not Connected";
  return `${camera.vendor} ${camera.model} (${camera.serial})`;
}

/** The part number of a description: what tells two models apart in a narrow place. */
export const partNumber = (description: string) =>
  description.replace(/ \(\S+\)$/, "").match(/\S*\d\S*$/)?.[0] ?? description;

export type CameraDescription = ReturnType<typeof describeCamera>;

function normalizePathSegment(segment: string) {
  return segment.trim().replace(/\s+/g, "-");
}

/** Only needs the identity fields — accepts a live `Camera` or a plain
 *  `{vendor, model, serial}` descriptor (e.g. `CameraInfo`), so callers can
 *  derive a config path without opening the camera. */
export function getCameraKey(camera: Pick<Camera, "vendor" | "model" | "serial">) {
  return [camera.vendor, camera.model, camera.serial]
    .map(normalizePathSegment)
    .join("_");
}

// Per-fovea extrinsic calibration sample. Lives here — the dependency-free,
// both-processes home for pure camera types — because both
// `orchestrator/calibration.ts` and `modules/calibrate-extrinsic/session.ts`
// need the type.
export type ExtrinsicData = {
  /** Outer + internal marker corners. */
  img_points: Point2d[];
  /** 3D positions of corresponding `img_points`. */
  obj_points: Point3d[];
  /** Absolute voltage reading (x, y) in volts. */
  voltage: Point2d;
  /** Angular position (x, y) from the wide camera, in radians. */
  angle: Point2d;
  /** MEASURED-magnification inputs. All optional — absent on legacy datasets,
   *  which then carry NO measured magnification. See
   *  `recordMagnification`/`fitMagnification` (@lib/coordinate-conversions). */
  /** Preferred: the WIDE (C) camera's outer quad of the SAME side
   *  marker this eye's fovea tracks (`C.side_pts[key]` at capture). */
  wide_img_points?: Point2d[];
  /** Fallback: the wide camera's own CENTER-marker outer quad
   *  (`C.img_pts.slice(0, 4)` at capture). */
  wide_center_points?: Point2d[];
  /** Marker sizes (mm) at capture — center is sized independently. */
  marker?: { side_mm: number; center_mm: number };
};

export type ExtrinsicDataset = ExtrinsicData[];

export function initCamera(camera: Camera, config: Partial<Camera>) {
  // Pixel format must be applied before acquisition starts (it changes the
  // stream payload size), so restore it first.
  if (config.pixel_format !== undefined) {
    try {
      camera.pixel_format = config.pixel_format;
    } catch (e) {
      console.warn("Failed to restore pixel format:", config.pixel_format, e);
    }
  }
  if (config.frame_rate_enable !== undefined)
    camera.frame_rate_enable = config.frame_rate_enable;
  if (!camera.frame_rate_enable && config.frame_rate !== undefined)
    camera.frame_rate = config.frame_rate;
  if (config.exposure_auto !== undefined)
    camera.exposure_auto = config.exposure_auto;
  if (camera.exposure_auto === "Off" && config.exposure !== undefined)
    camera.exposure = config.exposure;
  if (config.gain_auto !== undefined) camera.gain_auto = config.gain_auto;
  if (camera.gain_auto === "Off" && config.gain !== undefined)
    camera.gain = config.gain;
  return camera;
}
