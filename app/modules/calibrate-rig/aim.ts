// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Mirror voltages that look at a point of the display, from where the wide
// camera sees it and the calibration in force.
// spec: docs/spec/application/calibrate-rig.md#aim

import type { Point2d } from "core/Geometry";
import { planePose } from "@lib/rig-problem";
import { add, apply, column, dot, scale, sub, type Vec3 } from "@lib/rig-model";
import type { Eye } from "@lib/eyes";

const { atan, atan2, tan, abs, hypot, max, min } = Math;

/** Part of the panel's half size inside which a mirror still looks at the pattern. */
const PANEL_EDGE = 0.92;
/** Two aims closer than this are one. */
const SAME_VOLTS = 8;

export interface Panel {
  /** mm on the display to mm from the wide camera. */
  R: number[];
  t: Vec3;
}

/** `dots`: x, y on the display (mm) and the tangents of the undistorted wide direction. */
export const panelPose = (dots: Float64Array): Panel => planePose({ dots }, [1, 0, 0]);

/** An eye's calibration in force. */
export interface EyeSteering {
  toVolts(angle: Point2d): Point2d;
  toAngle(volts: Point2d): Point2d;
  /** Largest usable voltage per axis. */
  reachVolts: number;
}

export interface Aim {
  volts: Point2d;
  /** The display point it looks at, mm. */
  at: Point2d;
}

const pivotX = (eye: Eye, baselineMm: number) => ((eye === "L" ? -1 : 1) * baselineMm) / 2;

/** The eye's own angle to a display point. */
export function ownAngle({ R, t }: Panel, eye: Eye, baselineMm: number, { x, y }: Point2d): Point2d {
  const [X, Y, Z] = add(apply(R, [x, y, 0]), t);
  return { x: atan2(X - pivotX(eye, baselineMm), Z), y: atan(Y / Z) };
}

/** The display point an own angle meets. */
export function pointAt({ R, t }: Panel, eye: Eye, baselineMm: number, angle: Point2d): Point2d {
  const from: Vec3 = [pivotX(eye, baselineMm), 0, 0], normal = column(R, 2);
  // An own angle's vertical tangent is over the wide depth.
  const gaze: Vec3 = [tan(angle.x), tan(angle.y), 1];
  const reach = dot(sub(t, from), normal) / dot(gaze, normal), hit = sub(add(from, scale(gaze, reach)), t);
  return { x: dot(hit, column(R, 0)), y: dot(hit, column(R, 1)) };
}

/** `error`: how far the eye was found to look beside its calibration, own angle.
 *  An aim past the mirror's travel moves to its edge; null when that misses the panel. */
export function aimAt(panel: Panel, eye: Eye, baselineMm: number, half: readonly [number, number], point: Point2d, error: Point2d, steering: EyeSteering): Aim | null {
  const own = ownAngle(panel, eye, baselineMm, point);
  const asked = steering.toVolts({ x: own.x - error.x, y: own.y - error.y }), { reachVolts } = steering;
  const volts = { x: min(max(asked.x, -reachVolts), reachVolts), y: min(max(asked.y, -reachVolts), reachVolts) };
  if (volts.x === asked.x && volts.y === asked.y) return { volts, at: point };
  const edge = steering.toAngle(volts), at = pointAt(panel, eye, baselineMm, { x: edge.x + error.x, y: edge.y + error.y });
  return abs(at.x) <= PANEL_EDGE * half[0] && abs(at.y) <= PANEL_EDGE * half[1] ? { volts, at } : null;
}

/** Whether `aim` looks where one of `others` already does. */
export const repeats = (aim: Aim, others: readonly (Aim | null)[]): boolean =>
  others.some(o => o && hypot(o.volts.x - aim.volts.x, o.volts.y - aim.volts.y) < SAME_VOLTS);
