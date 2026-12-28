// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// When the markers are a sample, and where the mirrors stood for it.
// spec: docs/spec/application/calibrate-extrinsic.md

import type { Point2d } from "core/Geometry";
import { ConnectorError } from "@lib/connector/types";
import { EYES, type Eye, type Pos } from "@lib/eyes";

/** Marker offset from the eye's image centre, as a fraction of the image, that counts as centred. */
const CENTRED_OFFSET = 0.01;
const ROLES = ["L", "C", "R"] as const;

export interface MarkerSeen {
  /** Detected, and lately. */
  seen: boolean;
  detectedAtNs: bigint | null;
  /** From the image centre, as a fraction of the image. */
  offset: Point2d | null;
}

/** Why the markers are not a sample now: every one seen at or after `sinceNs`, both eyes centred. */
export function sampleFaultOf({ waiting, servo, markers, sinceNs }: {
  /** What the stopped servo waits for. */
  waiting: string | null;
  servo: { atLimit(eye: Eye): boolean } | null;
  markers: Record<(typeof ROLES)[number], MarkerSeen> | null;
  sinceNs: bigint;
}): ConnectorError | null {
  if (waiting !== null) return new ConnectorError("halted", waiting);
  if (!markers || !servo) return new ConnectorError("not_ready", "The marker servo runs only in the Calibrate step.");
  const missing = ROLES.filter(role => !markers[role].seen || (sinceNs > 0n && (markers[role].detectedAtNs ?? 0n) < sinceNs));
  if (missing.length) return new ConnectorError("no_marker", `No marker on ${missing.join(", ")}.`);
  const off = EYES.filter(eye => Math.hypot(markers[eye].offset!.x, markers[eye].offset!.y) > CENTRED_OFFSET);
  if (!off.length) return null;
  const limited = off.filter(eye => servo.atLimit(eye));
  return limited.length
    ? new ConnectorError("servo_at_limit", `${limited.join(", ")} cannot turn far enough to centre the marker.`)
    : new ConnectorError("not_settled", `The marker is not centred on ${off.join(", ")}.`);
}

type Volts = { left: Pos; right: Pos };
/** Each eye's modelled voltage at the middle of its own frame's exposure, or the pose now when none is known for it. */
export function sampleVolts(frameNs: Record<Eye, bigint | null>, voltsAt: (ns: bigint) => Volts | null, now: Volts): Record<Eye, Pos> {
  const of = (ns: bigint | null, side: keyof Volts) => ((ns === null ? null : voltsAt(ns)) ?? now)[side];
  return { L: of(frameNs.L, "left"), R: of(frameNs.R, "right") };
}
