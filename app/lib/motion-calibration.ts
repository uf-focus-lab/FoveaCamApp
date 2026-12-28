// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Host calibration records → the motion thread's calibration.
// spec: docs/spec/orchestration/controller.md#motion-calibration

import type { Bounded, Calibration, EyeModel, MirrorRecord } from "core/Motion";
import type { MirrorAxisModel, MirrorDynamicsProfile } from "./mirror-dynamics.js";
import type { Pos } from "./eyes.js";
import { NO_DRIFT, pointingOf, type PointingDrift } from "./pointing-drift.js";
import type { RecordedCalibration, RecordedRegression } from "../../docs/schema/fovea.js";

/** A fitted regression as `core/Regression` exposes it. */
export type FittedMap = {
  expansions: readonly string[];
  parameters: Record<"x" | "y", readonly number[]>;
  predict(input: Pos): Pos;
};

export type SteeringFit = { A2V: FittedMap; V2A: FittedMap };

/** Terms of the motion kernel's Cubic2, the expansion of ply [3, 2, 1, 0]. */
const CUBIC_TERMS = 10;
/** Terms of the native homography map, the expansion of ply [2, 1, 0]. */
const QUADRATIC_EXPANSIONS = ["x^{2}", "x * y", "y^{2}", "x", "y", ""];

/** The bessel corner of the driver filter per Hz of filter setting (72 Hz at
 *  the 120 Hz setting). */
export const BESSEL_CORNER_PER_SETTING = 0.6;
const BASELINE_FILTER_HZ = 120;

function cubic(map: FittedMap, name: string): { x: number[]; y: number[] } {
  const { x, y } = map.parameters;
  if (map.expansions.length !== CUBIC_TERMS || x.length !== CUBIC_TERMS || y.length !== CUBIC_TERMS)
    throw new Error(`${name} is not a full cubic in two variables`);
  return { x: [...x], y: [...y] };
}

export type CubicEyeModel = Exclude<EyeModel, "identity" | null>;

export function eyeModelOf(fit: SteeringFit, drift?: PointingDrift | null): CubicEyeModel {
  return {
    a2v: cubic(fit.A2V, "A2V"),
    v2a: cubic(fit.V2A, "V2A"),
    drift: pointingOf(drift ?? NO_DRIFT),
  };
}

/** Between one eye's own angle, rad, and its volts. */
export type PlannedMap = { volts(angle: Pos): Pos; angle(volts: Pos): Pos };

/** The planner's own map of `eyeModelOf(fit, drift)`: with the pointing drift, without the roll. */
export function plannedMap(fit: SteeringFit, drift?: PointingDrift | null): PlannedMap {
  const d = pointingOf(drift ?? NO_DRIFT);
  return {
    volts: ({ x, y }) => fit.A2V.predict({ x: x - d.x, y: y - d.y }),
    angle(volts) {
      const { x, y } = fit.V2A.predict(volts);
      return { x: x + d.x, y: y + d.y };
    },
  };
}

/** The angle the planner takes to exactly `volts`: `angle` is a fit of its own, which `volts` does not lead back from. */
export function steeredAngle({ volts: toVolts, angle: toAngle }: PlannedMap, volts: Pos): Pos {
  const to = toAngle(volts);
  let { x, y } = to;
  for (let i = 0; i < 4; i++) {
    const back = toAngle(toVolts({ x, y }));
    x += to.x - back.x;
    y += to.y - back.y;
  }
  return { x, y };
}

/** Each homography element's quadratic in the mirror angle, for the native
 *  pose link; undefined for a fit of another expansion. */
export function homographyMapOf(map: RecordedRegression): number[][] | undefined {
  if (map.expansions.length !== QUADRATIC_EXPANSIONS.length) return undefined;
  if (map.expansions.some((term, i) => term !== QUADRATIC_EXPANSIONS[i])) return undefined;
  const rows = Array.from({ length: 9 }, (_, e) => map.parameters[String(e)]);
  if (!rows.every(row => row?.length === QUADRATIC_EXPANSIONS.length)) return undefined;
  return rows.map(row => [...row!]);
}

/** Rad per volt of each axis at rest, from the steering fit. */
export function steeringGain(fit: Pick<SteeringFit, "V2A">, stepVolts = 1): Pos {
  const at = (x: number, y: number) => fit.V2A.predict({ x, y });
  const px = at(stepVolts, 0), nx = at(-stepVolts, 0);
  const py = at(0, stepVolts), ny = at(0, -stepVolts);
  return {
    x: Math.abs(px.x - nx.x) / (2 * stepVolts),
    y: Math.abs(py.y - ny.y) / (2 * stepVolts),
  };
}

type Bound = Exclude<Bounded, number>;

function bounded(value: number, [min, max]: readonly [number, number]): Bound {
  return { value, min, max };
}

function axisOf(model: MirrorAxisModel, gain: number, tiltLimitRad: number) {
  const delay = Math.max(0, model.delayUs);
  return {
    resonanceHz: bounded(model.resonanceHz, model.resonanceBoundsHz),
    q: bounded(model.q, model.qBounds),
    gainRadPerVolt: gain,
    delayUs: {
      value: delay,
      min: Math.max(0, delay - model.timingUncertaintyUs),
      max: delay + model.timingUncertaintyUs,
    },
    tiltLimitRad,
  };
}

/** One eye of a qualified mirror-dynamics profile as a controller mirror
 *  record. The profile was measured on the baseline filter only, so its lifted
 *  setting drives without the filter. */
export function mirrorRecordOf(
  profile: MirrorDynamicsProfile,
  side: "L" | "R",
  gain: Pos,
): MirrorRecord {
  const eye = profile.eyes[side];
  const tilt = profile.limits.maxMechanicalTiltRad;
  return {
    x: axisOf(eye.x, gain.x, tilt),
    y: axisOf(eye.y, gain.y, tilt),
    filter: {
      model: "bessel5",
      measuredHz: BASELINE_FILTER_HZ,
      profileHz: [BASELINE_FILTER_HZ, 0],
      cornerPerSetting: BESSEL_CORNER_PER_SETTING,
    },
    voltageLimit: profile.limits.voltageLimit,
    slewVoltsPerMs: profile.limits.maxSlewVoltsPerMs,
  };
}

export interface MotionCalibrationInputs {
  id: string;
  steering: { L: SteeringFit; R: SteeringFit };
  drift?: { L?: PointingDrift | null; R?: PointingDrift | null };
  baselineMm: number;
  /** A qualified mirror-dynamics profile; without it the plant is the nominal mirror. */
  mirror?: MirrorDynamicsProfile | null;
  /** Mirror records read from the controller; they take precedence over a
   *  profile. */
  mirrorRecords?: [MirrorRecord, MirrorRecord] | null;
  /** Each eye's angle → fovea-to-wide homography, for recordings and the
   *  native pose link. */
  homographies?: { L: RecordedRegression; R: RecordedRegression };
}

const homographiesOf = new WeakMap<Calibration, { L: RecordedRegression; R: RecordedRegression }>();

function regression(map: { expansions: readonly string[]; parameters: Record<string, readonly number[]> }): RecordedRegression {
  return {
    expansions: [...map.expansions],
    parameters: Object.fromEntries(Object.entries(map.parameters).map(([k, v]) => [k, [...v]])),
  };
}

/** The calibration as recordings carry it; null when an eye runs a cubic model
 *  without a known homography. Identity eyes record as null. */
export function recordedCalibration(calibration: Calibration): RecordedCalibration | null {
  const homographies = homographiesOf.get(calibration);
  const eye = (i: 0 | 1, side: "L" | "R") => {
    const model = calibration.eyeModels?.[i];
    if (!model || model === "identity") return null;
    const a2h = homographies?.[side];
    if (!a2h) return undefined;
    return { v2a: { x: [...model.v2a.x], y: [...model.v2a.y] }, drift: { x: model.drift?.x ?? 0, y: model.drift?.y ?? 0 }, a2h };
  };
  const left = eye(0, "L");
  const right = eye(1, "R");
  if (left === undefined || right === undefined) return null;
  return { id: calibration.id ?? "", left, right };
}

export function motionCalibration(inputs: MotionCalibrationInputs): Calibration {
  const { steering, drift, mirror, homographies } = inputs;
  const eye = (side: "L" | "R"): CubicEyeModel => {
    const model = eyeModelOf(steering[side], drift?.[side]);
    const a2h = homographies && homographyMapOf(homographies[side]);
    return a2h ? { ...model, a2h } : model;
  };
  const calibration: Calibration = {
    id: inputs.id,
    eyeModels: [eye("L"), eye("R")],
    geometry: { baselineMm: inputs.baselineMm },
  };
  if (inputs.mirrorRecords) calibration.mirror = { records: inputs.mirrorRecords };
  else if (mirror)
    calibration.mirror = {
      records: [
        mirrorRecordOf(mirror, "L", steeringGain(steering.L)),
        mirrorRecordOf(mirror, "R", steeringGain(steering.R)),
      ],
    };
  if (homographies)
    homographiesOf.set(calibration, { L: regression(homographies.L), R: regression(homographies.R) });
  return calibration;
}

/** The calibration with every eye's drift removed: its angles are the
 *  steering fits' raw angles. */
export function rawSteering(calibration: Calibration): Calibration {
  const eye = (model: EyeModel): EyeModel =>
    model && model !== "identity" ? { ...model, drift: { ...NO_DRIFT } } : model;
  const models = calibration.eyeModels;
  const raw: Calibration = {
    ...calibration,
    id: `${calibration.id ?? ""}/raw-steering`,
    eyeModels: models ? [eye(models[0]), eye(models[1])] : models,
  };
  const homographies = homographiesOf.get(calibration);
  if (homographies) homographiesOf.set(raw, homographies);
  return raw;
}

export const IDENTITY_CALIBRATION_ID = "identity";

/** Raw volts on both eyes, for apps that run before a steering fit exists. */
export function identityCalibration(): Calibration {
  return { id: IDENTITY_CALIBRATION_ID, eyeModels: ["identity", "identity"] };
}
