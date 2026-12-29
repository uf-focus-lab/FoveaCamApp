// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Where the two eyes aim: the target, each eye's trim and what the eyes share.
// spec: docs/spec/application/mirror-link.md#targeting

import type { Point2d } from "core/Geometry";
import { EYES, type Eye, type Pos } from "@lib/eyes";
import { fixation, vergeToDistance } from "@lib/stereo";
import { eyesShortBy, flownAt, flownVolts, isShort, NO_SHORT, type Asked, type EyeShort } from "@lib/mirror-refusal";
import type { VergenceSeed } from "@lib/vergence/vergence";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { radians } from "@orchestrator/fovea-pipeline";
import type { MotionSession } from "@orchestrator/motion-session";
import type { ServerSession } from "@orchestrator/runtime";
import { restTracks, TRACK } from "@orchestrator/vergence-tracks";
import type { mirrorLink } from "./contract";
import type { IdleRecord } from "./idle-record";
import { scanAngles } from "./scan";

/** Below this a `verge`/`shift` write is the loop's own mirror, not a slider move. */
export const DOF_EPS = 1e-9;

export interface PoseDeps {
  s: Pick<ServerSession<typeof mirrorLink>, "state">;
  triple(): Pick<CalibratedTriple, "conv" | "undistort" | "planned"> | null;
  /** The motion lease on both eyes, from activation to teardown. */
  motion(): MotionSession | null;
  /** The vergence loop holds what the eyes share. */
  engaged(): boolean;
  /** The loop's nodes run and feed the eyes' tracks. */
  looping(): boolean;
  scanning(): boolean;
  idle: Pick<IdleRecord, "send">;
}

export function createPose({ s, triple, motion, engaged, looping, scanning, idle }: PoseDeps) {
  const pose = {
    /** The scan center: always whatever `steer` last set (spec §targeting). */
    target: { x: 0, y: 0 } as Point2d,
    targetAngle: { x: 0, y: 0 } as Point2d,
    /** What the two eyes share, as the loop last showed it or was last told. */
    dof: { pan: { x: 0, y: 0 }, verge: 0, v_shift: 0 } as VergenceSeed,
    /** Per-eye trims from `steerEye`, in each eye's own angles. */
    eyeTrim: { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } } as Record<Eye, Point2d>,
    /** The lanes follow the tracks the `vergence` node feeds. */
    tracked: false,
    heldDof, anglesAt, voltsFor, centerAngles, eyeCenter, isShort: () => standsShort() !== null, standingAngles, standingVolts, scanCenterAngle, projectPx, aim, shortOf,
  };
  const { eyeTrim } = pose;

  /** The DOF the pose chain reads. Engaged: the node's (the
   *  sliders show it as `telemetry.vergence_dof`). Off: the sliders, with
   *  no `pan` — a disengage folds the correction into the target ray, so the
   *  two branches agree across the transition. */
  function heldDof(): VergenceSeed {
    return engaged()
      ? pose.dof
      : {
          pan: { x: 0, y: 0 },
          verge: s.state.verge,
          v_shift: radians(s.state.shift),
        };
  }

  /** Per-eye angles for a scan offset (zero offset = the aimed center). */
  function anglesAt(offset: Point2d, includeEyeTrim = true): { l: Point2d; r: Point2d } {
    const h = heldDof();
    const angles = scanAngles(
      scanCenterAngle(),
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
    const t = triple();
    if (!t) return { l: { x: 0, y: 0 }, r: { x: 0, y: 0 } };
    return { l: t.conv.A2V.L(angles.l), r: t.conv.A2V.R(angles.r) };
  }

  function centerAngles(): { l: Point2d; r: Point2d } {
    return anglesAt({ x: 0, y: 0 });
  }
  function eyeCenter(side: Eye): Point2d {
    return centerAngles()[side === "L" ? "l" : "r"];
  }

  /** The scan's center ray in the wide angular frame, `A0 + pan`. */
  function scanCenterAngle(): Point2d {
    const p = heldDof().pan;
    return { x: pose.targetAngle.x + p.x, y: pose.targetAngle.y + p.y };
  }

  const askedOf = (): Record<Eye, Asked> => {
    const { l, r } = centerAngles();
    return { L: { angles: l }, R: { angles: r } };
  };

  /** What the idle eyes stop short of their aim by, null while both reach it. */
  function standsShort(): Record<Eye, Pos> | null {
    const short = motion()?.lease.shortfall;
    return short && EYES.some(eye => isShort(short[eye])) ? short : null;
  }

  /** The angles the eyes stand at for the center: an idle eye past its range is at its edge. */
  function standingAngles(): { l: Point2d; r: Point2d } {
    const t = triple(), short = standsShort(), { l, r } = centerAngles();
    if (!t || !short) return { l, r };
    return { l: flownAt(short.L, { angles: l }, t.planned.L), r: flownAt(short.R, { angles: r }, t.planned.R) };
  }

  /** The volts there; at an edge the lane's own, which no way back from the angles gives exactly. */
  function standingVolts(): { l: Pos; r: Pos } {
    const t = triple(), short = standsShort(), { L, R } = askedOf(), volts = voltsFor(centerAngles());
    if (!t || !short) return volts;
    return {
      l: isShort(short.L) ? flownVolts(short.L, L, t.planned.L) : volts.l,
      r: isShort(short.R) ? flownVolts(short.R, R, t.planned.R) : volts.r,
    };
  }

  /** The idle aim's `shortfall` as its pads show it. */
  function shortOf(shortfall: Record<Eye, Pos>): EyeShort {
    const t = triple();
    return t ? eyesShortBy(shortfall, askedOf(), t.planned) : NO_SHORT;
  }

  /** Wide-px projection of an eye's angle; {0,0} uncalibrated. */
  function projectPx(angle: Point2d): Point2d {
    const t = triple();
    return t?.undistort ? t.conv.A2P.C(angle, false) : { x: 0, y: 0 };
  }

  /** Aims the idle mirrors (spec §actuation); a scan aims its own. Angles need the triple's
   *  steering calibration in the motion thread, so nothing is sent before
   *  it lands, and the pose is re-sent when the bound controller changes.
   *  An eye aimed past its range stands at its edge. Only a steering action
   *  ends a halt, so nothing is sent during one, nor to an eye none has named since. */
  function aim(): void {
    const m = motion();
    if (!m || !triple() || scanning() || m.halted) return;
    if (looping()) {
      if (!pose.tracked) followLoop(m);
      return;
    }
    const h = heldDof();
    const trimmed = EYES.some(side => eyeTrim[side].x !== 0 || eyeTrim[side].y !== 0);
    if (!trimmed && Math.abs(h.v_shift) < DOF_EPS)
      idle.send(EYES, true, () => m.follow("both", { angles: scanCenterAngle(), ...fixation(vergeToDistance(h.verge, s.state.baseline)) }));
    else {
      const A = centerAngles();
      idle.send(EYES, true, () => m.follow("both", { angles: [A.l, A.r] }));
    }
  }

  /** Gives the idle lanes to the tracks, which stand on the held pose until the
   *  node's next result. */
  function followLoop(m: MotionSession): void {
    if (!m.aimable) return;
    restTracks(m.lease, { ray: pose.targetAngle, ...heldDof(), baselineMm: s.state.baseline, turn: eyeTrim });
    const taken = EYES.map(eye => idle.send([eye], false, () => m.follow(eye, { track: TRACK[eye] })));
    pose.tracked = taken.every(Boolean);
  }

  return pose;
}

export type Pose = ReturnType<typeof createPose>;
