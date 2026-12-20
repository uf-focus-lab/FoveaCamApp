// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Bounded, MirrorRecord, Visit } from "core/Motion";
import type { Axis, Spot } from "./analysis";
import type { RigIdentity } from "./contract";
import type { PathSample, Pt } from "./procedure";
import type { LiveEye, Segment, VoltagePair } from "./study";
import type { DynamicsRaster } from "./types";
import type { ControllerDisarm } from "@lib/orchestrator/contracts";
import { magnitude, response, type PlantAxis } from "./plant";

/** What one triggered frame shows, independent of the visit it belongs to. */
export type FrameAnalysis = {
  spots: Spot[];
  brightest: number;
  /** Brightest blob above the noise floor alone, when no spot clears the threshold. */
  faint: Pt | null;
  noise: { median: number; sigma: number };
  /** Lit-pixel centroid and covariance, or why there is none. */
  spread: { x: number; y: number; sxx: number; syy: number; sxy: number } | null;
  spreadInvalid?: string;
};

/** One eye's side of an exposure: strobe edges and the commanded and
 *  intended paths, controller µs. Segments in d units, mirror in volts. */
export type ExposureSide = { riseUs: number; fallUs: number; segments: Segment[]; mirror: PathSample[] };

export type Exposure<R> = {
  exposureId: number; role: R; side: ExposureSide;
  /** The frame at sensor depth, held until `take` settles. */
  raster(): DynamicsRaster | null;
};

export type Plan<R> = { visits: Visit[]; roles: Map<number, R> };
export type EyeTiming = { readoutUs: number; minPulseUs: number; maxPulseUs: number };

/** The wide search: the LED, or why none was isolated with every competing
 *  flash and the measured contrast; `message` only for a camera fault. */
export type WideFind = { spot: (Pt & { peak: number }) | null; rejection: "none" | "multiple" | "busy" | null;
  candidates: Pt[]; detail: string; raster: DynamicsRaster | null; message: string };

const CUT_CAUSE: Partial<Record<ControllerDisarm, string>> = {
  lease: "host stalled", watchdog: "its watchdog fired", crash: "it restarted", fault: "a driver fault",
};
/** The controller cut the mirror drivers on its own; they stay off until the operator re-arms them. */
export function mirrorCut(reason: ControllerDisarm) {
  const cause = CUT_CAUSE[reason];
  return Object.assign(new Error(cause ? "Controller cut the mirrors: " + cause : "Mirror output is off"), { cut: reason });
}

/** The hardware the procedure measures: the leased cameras, the motion
 *  lease in identity volts, and the controller's records. */
export interface Rig {
  readonly identity: RigIdentity;
  readonly stored: Record<LiveEye, MirrorRecord | null>;
  readonly dPerVolt: number;
  readonly voltageLimit: number;
  /** The aim limit within the lane range: no commanded position leaves ±this, volts. */
  readonly envelopeV: number;
  /** Lane slew in the granted profile, V/ms, when the stream reports one. */
  readonly slewVPerMs: number | null;
  /** Fovea gain in use, dB, and the camera's range. */
  readonly gainDb: Record<LiveEye, number>;
  readonly gainRange: Record<LiveEye, { min: number; max: number }>;
  setGain(eye: LiveEye, db: number): Promise<void>;
  /** Largest |command| on either axis the planner reported for each eye's
   *  running program, volts; `cb` hears it while programs run. */
  watchCommand(cb: ((peak: Record<LiveEye, number>) => void) | null): void;
  /** Stereo baseline the LED search spaces its disparity steps by. */
  readonly baselineMm: number;
  readonly size: Record<LiveEye | "C", { width: number; height: number; max: number }>;
  /** Steering gain of one drive axis, rad/V, when the rig has a steering calibration. */
  steeringGain(eye: LiveEye, axis: Axis): Bounded | undefined;
  /** Image direction of a +x and a +y drive step at `pose`, when the steering calibration predicts one. */
  expectedSteps(eye: LiveEye, pose: Pt): { x: Pt; y: Pt } | null;
  /** Host time phase anchors refer to. */
  nowNs(): bigint;
  /** Auto alignment only. */
  locateWide(signal: AbortSignal): Promise<WideFind>;
  aimPose(wide: Pt, distanceMm: number | null): VoltagePair;
  refineAim(eye: LiveEye, held: Pt, spot: Pt): Pt;
  /** Holds the mirrors at `pose` once the planner has them there. */
  hold(pose: VoltagePair, signal: AbortSignal): Promise<void>;
  /** Aborts, with a `mirrorCut` error, when the controller cuts the mirror drivers. */
  readonly cut: AbortSignal;
  /** The newest free-running fovea frame since the last call, or nothing. */
  preview(eye: LiveEye): DynamicsRaster | undefined;
  resetPreview(): void;
  /** Switches the foveas to triggered exposures. */
  arm(signal: AbortSignal): Promise<Record<LiveEye, EyeTiming>>;
  /** Flies the visits on repeat and hands over each exposure with a matched
   *  frame until `done`, one eye's in order; a frame is held until its
   *  `take` settles. False when `limitMs` passes first. Throws on a refused
   *  list, a visit leaving the envelope or a drive fault. */
  expose<R extends { eye: LiveEye }>(plan: Plan<R>, take: (exposure: Exposure<R>) => void | Promise<void>, done: () => boolean,
                                     signal: AbortSignal, limitMs: number): Promise<boolean>;
  /** Plans with these records for this lease; null plans without a mirror model. */
  useMirror(records: [MirrorRecord, MirrorRecord] | null): void;
  /** Throws unless the controller grants the baseline profile. */
  checkProfile(): void;
  /** Halts, steers to neutral, restores the cameras and releases every lease. */
  close(): Promise<void>;
}

export const NOT_BASELINE = "The controller did not grant the baseline profile";

/** Half extent of a shape on each axis around its centre, in the centre's units. */
export function shapeExtent(shape: Visit["shape"]): Pt {
  if (!shape) return { x: 0, y: 0 };
  const c = Math.abs(Math.cos(shape.axisRad ?? 0)), s = Math.abs(Math.sin(shape.axisRad ?? 0));
  switch (shape.kind) {
    case "ring": {
      const r = shape.ratio ?? 1;
      return { x: shape.ampRad * Math.hypot(c, r * s), y: shape.ampRad * Math.hypot(s, r * c) };
    }
    case "line":
      return { x: shape.ampRad * c, y: shape.ampRad * s };
    default:
      return { x: shape.ampXRad * c + shape.ampYRad * s, y: shape.ampXRad * s + shape.ampYRad * c };
  }
}

/** The farthest any visit of `visits` reaches on either axis, volts: its
 *  target plus its shape's extent on that axis. */
export function visitReach(visits: readonly Visit[]) {
  let reach = 0;
  for (const visit of visits) {
    const at = (visit.target as { volts?: Pt }).volts;
    if (!at) continue;
    const extent = shapeExtent(visit.shape);
    reach = Math.max(reach, Math.abs(at.x) + extent.x, Math.abs(at.y) + extent.y);
  }
  return reach;
}

export function assertWithinEnvelope(visits: readonly Visit[], envelopeV: number) {
  const reach = visitReach(visits);
  if (reach > envelopeV + 1e-9)
    throw Object.assign(new Error(`Drive reaches ${reach.toFixed(2)} V, beyond the ${envelopeV} V aim limit`), { outside: true });
}

/** Refuses a ring whose command, raised by the plant inverse of `record`
 *  to make the mirror trace the intended amplitude, would pass the limit. */
/** Headroom a plan keeps under the aim limit, volts: the planner's
 *  transfer into a drive overshoots its steady command, by up to a quarter
 *  of a compensated drive's swing on the rig. */
export const commandMarginV = (swingV: number, compensated: boolean) =>
  PLAN_MARGIN_V + (compensated ? COMPENSATED_OVERSHOOT : UNCOMPENSATED_OVERSHOOT) * swingV;
const PLAN_MARGIN_V = 0.02, COMPENSATED_OVERSHOOT = 0.25, UNCOMPENSATED_OVERSHOOT = 0.01;

/** Refuses, before it flies, a compensated drive whose command would pass
 *  the aim limit less the planner's overshoot margin. */
export function assertCompensatedWithin(center: Pt, amplitudeV: number, hz: number, axes: PlantAxis[], envelopeV: number) {
  const boost = Math.max(1, ...axes.map(axis => 1 / magnitude(response(axis, hz))));
  const aim = Math.max(Math.abs(center.x), Math.abs(center.y)), swing = amplitudeV * boost, margin = commandMarginV(swing, true);
  if (aim + swing + margin > envelopeV + 1e-9)
    throw Object.assign(new Error(`No room under the aim limit at ${hz} Hz: aim ${aim.toFixed(2)} V + compensated drive ` +
      `${swing.toFixed(2)} V + margin ${margin.toFixed(2)} V > ${envelopeV} V`), { outside: true, refused: true });
}

/** Rounding a reported command may show past the limit, volts. */
export const COMMAND_SLACK_V = 0.01;
export function assertCommandWithin(peak: Record<LiveEye, number>, envelopeV: number) {
  for (const eye of ["L", "R"] as const) if (peak[eye] > envelopeV + COMMAND_SLACK_V)
    throw Object.assign(new Error(`${eye === "L" ? "Left" : "Right"} command reached ${peak[eye].toFixed(2)} V, beyond the ${envelopeV} V aim limit`),
      { outside: true });
}

export function assertPoseWithin(pose: VoltagePair, envelopeV: number) {
  const reach = Math.max(...[pose.left, pose.right].flatMap(p => [Math.abs(p.x), Math.abs(p.y)]));
  if (reach > envelopeV + 1e-9)
    throw Object.assign(new Error(`Aim pose reaches ${reach.toFixed(2)} V, beyond the ${envelopeV} V aim limit`), { outside: true });
}
