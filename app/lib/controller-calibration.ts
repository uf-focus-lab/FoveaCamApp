// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Calibration on the controller: validity of the stored set, and conversion
// between host calibration results and controller record payloads.
// spec: docs/spec/orchestration/calibration-store.md

import type { Bounded as MotionBounded, MirrorRecord } from "core/Motion";
import type { Point2d } from "core/Geometry";
import type { PointingDrift } from "./pointing-drift.js";
import type { CameraCalibration, Mat } from "core/Vision";
import {
  ROLES,
  SLOTS,
  acceptedSchema,
  crc32,
  slotName,
  type BindingPayload,
  type Bounded,
  type CameraPayload,
  type CameraRole,
  type MirrorPayload,
  type RecordHeader,
  type RecordStatus,
  type RigPayload,
  type SteeringPayload,
  type Subject,
} from "./calibration-codec.js";
import { makeMat } from "./mat.js";

/** Config-store directories, by controller serial: the records read from it, and the ID of its last binding. */
export const HOST_COPY_STORE = "controller-records";
export const LAST_BINDING_STORE = "controller-last-binding";
/** What it was when an app last read it ({@link LastSeen}). */
export const LAST_SEEN_STORE = "controller-last-seen";

export type BindResult = "match" | "mismatch" | "absent" | "unknown";

/** The last BIND of this connection: what the host sent and the reply. */
export type BindState = {
  serials: Record<CameraRole, number>;
  results: [BindResult, BindResult, BindResult];
  reassigned: number;
  revision: number;
};

export type ValidityState = "unknown" | "valid" | "reassigned" | "invalid";

export type CalibrationValidity = {
  state: ValidityState;
  /** The failing or reassigned role, `rig` for rig-wide records, null when
   *  no single role is at fault. */
  role: Subject | null;
  reason: string | null;
};

/** `firmware` is the protocol's version too: a build connects to its own version only. */
export type LastSeen = { at: string; firmware: string; revision: number; calibration: CalibrationValidity };

export type ManifestEntry = Pick<RecordHeader, "kind" | "subject" | "id" | "schema"> & {
  status: RecordStatus | "unknown";
};

export type ValidityInputs = {
  storeIgnored: boolean;
  entries: readonly ManifestEntry[];
  /** The decoded Binding record; null when none decodes. */
  binding: BindingPayload | null;
  bind: BindState | null;
};

export const UNKNOWN_VALIDITY: CalibrationValidity = { state: "unknown", role: null, reason: null };

const invalid = (role: Subject | null, reason: string): CalibrationValidity => ({ state: "invalid", role, reason });

const STATUS_REASON: Record<Exclude<RecordStatus, "ok">, string> = {
  badCrc: "has a bad CRC",
  unknownSchema: "has a schema this host does not know",
  badLength: "has a bad length",
};

/** Valid only when every role matches, every record the binding names is
 *  present with a good CRC, and this host accepts every schema. */
export function calibrationValidity({ storeIgnored, entries, binding, bind }: ValidityInputs): CalibrationValidity {
  if (storeIgnored) return invalid(null, "The controller ignores its store after repeated watchdog resets");
  const bindingEntry = entries.find(e => e.kind === "binding");
  if (bindingEntry && bindingEntry.status !== "ok") return invalid("rig", `The binding record ${STATUS_REASON[bindingEntry.status as Exclude<RecordStatus, "ok">] ?? "is unreadable"}`);
  if (!binding) return invalid("rig", "No binding record on the controller");
  if (!bind) return invalid(null, "The cameras are not bound in this connection");
  for (const [i, role] of ROLES.entries()) {
    const result = bind.results[i];
    if (result === "match") continue;
    const open = bind.serials[role];
    if (result === "absent" || !binding.serials[i]) return invalid(role, `No camera ${role} in the binding`);
    if (!open) return invalid(role, `Camera ${role} (${binding.serials[i]}) is not open`);
    return invalid(role, `Camera ${role} is ${open}; the calibration is bound to ${binding.serials[i]}`);
  }
  for (const [slot, id] of binding.records.entries()) {
    if (!id) continue;
    const [kind, subject] = SLOTS[slot]!;
    const entry = entries.find(e => e.id === id && e.kind === kind && e.subject === subject);
    if (!entry) return invalid(subject, `${slotName(slot)} record is missing`);
    if (entry.status !== "ok") return invalid(subject, `${slotName(slot)} record ${STATUS_REASON[entry.status as Exclude<RecordStatus, "ok">] ?? "is unreadable"}`);
    if (!acceptedSchema(entry)) return invalid(subject, `${slotName(slot)} record ${STATUS_REASON.unknownSchema}`);
  }
  const reassigned = ROLES.find((_, i) => bind.reassigned & (1 << i));
  if (reassigned) return { state: "reassigned", role: reassigned, reason: `Calibrated with a reassigned camera ${reassigned}` };
  return { state: "valid", role: null, reason: null };
}

/** A camera serial as the controller stores it: the decimal serial, else its
 *  CRC-32. */
export function cameraSerialNumber(serial: string): number {
  if (/^\d+$/.test(serial) && Number(serial) <= 0xffffffff) return Number(serial);
  return crc32(new TextEncoder().encode(serial));
}

// ---- host results → payloads ------------------------------------------------

const f32 = (v: number) => Math.fround(v);

type Coefficients = { expansions: readonly string[]; parameters: Record<string, readonly number[]> };

function coefficients(map: Coefficients, target: string, terms: number, name: string): number[] {
  const values = map.parameters[target];
  if (map.expansions.length !== terms || !values || values.length !== terms)
    throw new Error(`${name} needs ${terms} terms per output`);
  return values.map(f32);
}

export type SteeringFitInput = { A2V: Coefficients; V2A: Coefficients; A2H: Coefficients };

export function steeringPayload(fit: SteeringFitInput, drift?: PointingDrift | null, magnification?: number | null): SteeringPayload {
  return {
    angle_to_volts: { x: coefficients(fit.A2V, "x", 10, "A2V"), y: coefficients(fit.A2V, "y", 10, "A2V") },
    volts_to_angle: { x: coefficients(fit.V2A, "x", 10, "V2A"), y: coefficients(fit.V2A, "y", 10, "V2A") },
    drift_x: f32(drift?.x ?? 0),
    drift_y: f32(drift?.y ?? 0),
    magnification: f32(magnification ?? 0),
    angle_to_homography: {
      h: Array.from({ length: 9 }, (_, e) => coefficients(fit.A2H, String(e), 6, "A2H")),
    },
  };
}

export function cameraPayload(cal: Pick<CameraCalibration, "sensor_size" | "camera_matrix" | "dist_coeffs">): CameraPayload {
  const m = cal.camera_matrix;
  const d = Array.from({ length: 5 }, (_, i) => f32(Number(cal.dist_coeffs[i] ?? 0)));
  return {
    width: f32(cal.sensor_size.width),
    height: f32(cal.sensor_size.height),
    fx: f32(m[0]!),
    fy: f32(m[4]!),
    cx: f32(m[2]!),
    cy: f32(m[5]!),
    distortion: d,
  };
}

export type RigInputs = {
  baseline_mm?: number;
  zoom_override?: number;
  settle_time_us?: number;
  trigger_delay_us?: number;
  response_delay_us?: number;
  ring_lead_us?: number;
};

export function rigPayload(config: RigInputs): RigPayload {
  return {
    baseline_mm: f32(config.baseline_mm ?? 0),
    zoom_override: f32(config.zoom_override ?? 0),
    settle_us: f32(config.settle_time_us ?? 0),
    reserved: 0,
    trigger_delay_us: f32(config.trigger_delay_us ?? 0),
    response_delay_us: f32(config.response_delay_us ?? 0),
    ring_lead_us: f32(config.ring_lead_us ?? 0),
  };
}

const bounded = (b: MotionBounded): Bounded =>
  typeof b === "number"
    ? { value: f32(b), min: f32(b), max: f32(b) }
    : { value: f32(b.value), min: f32(b.min ?? b.value), max: f32(b.max ?? b.value) };

const FILTER_MODELS = ["none", "bessel5"] as const;

export function mirrorPayload(record: MirrorRecord): MirrorPayload {
  const axis = (a: MirrorRecord["x"]) => ({
    resonance_hz: bounded(a.resonanceHz),
    q: bounded(a.q),
    gain_rad_per_volt: bounded(a.gainRadPerVolt),
    delay_us: bounded(a.delayUs),
    tilt_limit_rad: f32(a.tiltLimitRad),
  });
  return {
    x: axis(record.x),
    y: axis(record.y),
    filter: {
      model: FILTER_MODELS.indexOf(record.filter.model),
      headroom_volts: record.headroomVolts ?? 0,
      measured_hz: record.filter.measuredHz,
      profile_hz: [...record.filter.profileHz],
      corner_per_setting: f32(record.filter.cornerPerSetting ?? 0),
    },
    voltage_limit: f32(record.voltageLimit),
    slew_volts_per_ms: f32(record.slewVoltsPerMs),
  };
}

// ---- payloads → host values -------------------------------------------------

export function mirrorRecordFrom(p: MirrorPayload): MirrorRecord {
  const axis = (a: MirrorPayload["x"]) => ({
    resonanceHz: { ...a.resonance_hz },
    q: { ...a.q },
    gainRadPerVolt: { ...a.gain_rad_per_volt },
    delayUs: { ...a.delay_us },
    tiltLimitRad: a.tilt_limit_rad,
  });
  const model = FILTER_MODELS[p.filter.model] ?? "none";
  return {
    x: axis(p.x),
    y: axis(p.y),
    filter: {
      model,
      measuredHz: p.filter.measured_hz,
      profileHz: [p.filter.profile_hz[0], p.filter.profile_hz[1]],
      ...(model === "bessel5" ? { cornerPerSetting: p.filter.corner_per_setting } : {}),
    },
    voltageLimit: p.voltage_limit,
    slewVoltsPerMs: p.slew_volts_per_ms,
    ...(p.filter.headroom_volts ? { headroomVolts: p.filter.headroom_volts } : {}),
  };
}

const CUBIC_TERMS = ["x^{3}", "x^{2} * y", "x * y^{2}", "y^{3}", "x^{2}", "x * y", "y^{2}", "x", "y", ""];
const QUADRATIC_TERMS = ["x^{2}", "x * y", "y^{2}", "x", "y", ""];

const cubicTerms = ({ x, y }: Point2d) => [x * x * x, x * x * y, x * y * y, y * y * y, x * x, x * y, y * y, x, y, 1];
const quadraticTerms = ({ x, y }: Point2d) => [x * x, x * y, y * y, x, y, 1];
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((s, v, i) => s + v * b[i]!, 0);

/** A fitted map evaluated from stored coefficients, shaped like a fitted
 *  `core/Regression`. */
export type StoredMap<O> = {
  features: string[];
  targets: string[];
  expansions: string[];
  parameters: Record<string, number[]>;
  predict(input: Point2d): O;
};

function cubicMap(c: { x: number[]; y: number[] }): StoredMap<Point2d> {
  return {
    features: ["x", "y"],
    targets: ["x", "y"],
    expansions: CUBIC_TERMS,
    parameters: { x: [...c.x], y: [...c.y] },
    predict(p) {
      const t = cubicTerms(p);
      return { x: dot(c.x, t), y: dot(c.y, t) };
    },
  };
}

function homographyMap(h: number[][]): StoredMap<Mat<Float64Array>> {
  const targets = h.map((_, e) => String(e));
  return {
    features: ["x", "y"],
    targets,
    expansions: QUADRATIC_TERMS,
    parameters: Object.fromEntries(h.map((row, e) => [String(e), [...row]])),
    predict(p) {
      const t = quadraticTerms(p);
      return makeMat(Float64Array.from(h, row => dot(row, t)), [3, 3]);
    },
  };
}

export type StoredExtrinsic = {
  A2V: StoredMap<Point2d>;
  V2A: StoredMap<Point2d>;
  A2H: StoredMap<Mat<Float64Array>>;
  magnification?: number;
};

export function steeringFrom(p: SteeringPayload) {
  return {
    A2V: cubicMap(p.angle_to_volts),
    V2A: cubicMap(p.volts_to_angle),
    A2H: homographyMap(p.angle_to_homography.h),
    magnification: p.magnification > 0 ? p.magnification : undefined,
    drift: { x: p.drift_x, y: p.drift_y } satisfies PointingDrift,
  };
}

export function cameraCalibrationFrom(p: CameraPayload): CameraCalibration {
  return {
    date: new Date(0),
    sensor_size: { width: p.width, height: p.height },
    camera_matrix: makeMat(Float64Array.of(p.fx, 0, p.cx, 0, p.fy, p.cy, 0, 0, 1), [3, 3]),
    dist_coeffs: makeMat(Float64Array.from(p.distortion), [1, 5]),
    rvecs: [],
    tvecs: [],
    rms: 0,
  };
}

export function rigConfigFrom(p: RigPayload) {
  return {
    baseline_mm: p.baseline_mm > 0 ? p.baseline_mm : undefined,
    zoom_override: p.zoom_override > 0 ? p.zoom_override : undefined,
    settle_time_us: p.settle_us,
    trigger_delay_us: p.trigger_delay_us || undefined,
    response_delay_us: p.response_delay_us || undefined,
    ring_lead_us: p.ring_lead_us || undefined,
  };
}
