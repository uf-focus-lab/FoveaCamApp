// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// What the platform sequence strip shows, as plain functions.
// spec: docs/spec/application/calibrate-extrinsic.md#sequence-strip

import type { ConnectorState, Operation } from "@lib/connector/types";
import type { PlatformAngles, PlatformBox, PlatformSequence, SequenceFault, SkippedPoint } from "./contract";
import { serpentine } from "./platform-sequence";

export type Grid = { cols: number; rows: number };

export interface Platform {
  state: "absent" | "present" | "ambiguous";
  title: string;
}

/** The platform is the one accessory that offers `moveTo`. */
export function platformOf({ config, error, peers }: Pick<ConnectorState, "config" | "error" | "peers">): Platform {
  const names = peers.filter(({ commands }) => commands.some(({ name }) => name === "moveTo")).map(({ name }) => name);
  if (names.length === 1) return { state: "present", title: `Platform · ${names[0]}` };
  if (names.length) return { state: "ambiguous", title: `Several accessories offer moveTo: ${names.join(", ")}` };
  return { state: "absent", title: error ?? (config.enabled ? "No connected accessory offers moveTo" : "The connector is off") };
}

export interface Blocks {
  /** Why the button does nothing now; null = it works. */
  limits: string | null;
  grid: string | null;
  capture: string | null;
}

export function blocks({ platform, sequence, notReady, untracked }: {
  platform: Platform;
  sequence: Pick<PlatformSequence, "phase" | "box">;
  notReady: string | null;
  /** Cameras without a fresh marker. */
  untracked: readonly string[];
}): Blocks {
  const running = sequence.phase === "idle" ? null : "A sequence is running";
  const start = running ?? notReady ?? (platform.state === "present" ? null : platform.title);
  return {
    limits: start,
    grid: start ?? (sequence.box ? null : "Find the limits first"),
    capture: running ?? notReady ?? (untracked.length ? `No marker on ${untracked.join(", ")}` : null),
  };
}

export interface LoggedGrid {
  /** Of the operation, epoch ms. */
  t: number;
  grid: Grid;
  /** Null until it ended. */
  skipped: SkippedPoint[] | null;
}

/** The newest grid an accessory asked for: telemetry names no columns and rows, the log does. */
export function loggedGrid(log: readonly Operation[]): LoggedGrid | null {
  const operation = log.findLast(({ command }) => command === "calibrate-extrinsic.runZigzag");
  const { cols, rows } = (operation?.args ?? {}) as Partial<Grid>;
  if (!operation || !cols || !rows) return null;
  const { skipped = null } = (operation.result ?? {}) as { skipped?: SkippedPoint[] };
  return { t: operation.t, grid: { cols, rows }, skipped };
}

export type PointMark = { state: "sampled" } | { state: "skipped"; fault: SequenceFault | null };
/** Outcome per grid point, by its index from 1; absent = not seen. */
export type Marks = Readonly<Record<number, PointMark>>;
export interface Track {
  /** Grid point of the newest telemetry; 0 before the first. */
  index: number;
  samples: number;
  marks: Marks;
}
export const NO_TRACK: Track = { index: 0, samples: 0, marks: {} };

/** Telemetry names the point but not its outcome: it was sampled if the records grew while it was current. */
export function follow(track: Track, { phase, index, total, lastFault }: PlatformSequence, samples: number): Track {
  if (total === null || index < track.index) return { index: total === null ? 0 : index, samples, marks: {} };
  const at = track.index, next: Track = { index, samples, marks: track.marks };
  if (!at || track.marks[at]) return next;
  const mark = (value: PointMark) => ({ ...next, marks: { ...track.marks, [at]: value } });
  if (samples > track.samples) return mark({ state: "sampled" });
  const left = index > at || (phase === "idle" && index === total);
  return left ? mark({ state: "skipped", fault: lastFault }) : next;
}

/** A finished grid names its failed points; every other one was sampled. */
export function outcome(points: number, skipped: readonly SkippedPoint[]): Marks {
  const marks: Record<number, PointMark> = {};
  for (let i = 1; i <= points; i++) marks[i] = { state: "sampled" };
  for (const { index, fault } of skipped) marks[index] = { state: "skipped", fault };
  return marks;
}

export interface MapPoint extends PlatformAngles {
  /** `passed`: visited before this window watched. */
  state: "pending" | "current" | "sampled" | "skipped" | "passed";
  title: string;
}

const degrees = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(1)}°`;

/** The grid in the order it is walked. */
export function mapPoints(box: PlatformBox, { cols, rows }: Grid, { phase, index, total }: Pick<PlatformSequence, "phase" | "index" | "total">, marks: Marks): MapPoint[] {
  return serpentine(box, cols, rows).map((angles, i) => {
    const n = i + 1, mark = marks[n];
    const fault = mark?.state === "skipped" && mark.fault ? ` · ${mark.fault.code} · ${mark.fault.message}` : "";
    return {
      ...angles,
      state: mark?.state ?? (total === null ? "pending" : n < index ? "passed" : phase === "zigzag" && n === index ? "current" : "pending"),
      title: `${n} · ${degrees(angles.pan)} ${degrees(angles.tilt)}${fault}`,
    };
  });
}

export const rangeText = (range: readonly [number, number] | undefined): string[] => range ? range.map(degrees) : ["—", "—"];

/** Half the side of the map in degrees: centre and the whole box, with room for the marks. */
export function mapReach(box: PlatformBox | null): number {
  const reach = box ? Math.max(...box.pan.map(Math.abs), ...box.tilt.map(Math.abs)) : 0;
  return (reach || 10) * 1.15;
}

/** The fault that ended the last sequence; one that only ended an arm or skipped a point is not. */
export function endFault({ phase, index, total, lastFault, box }: PlatformSequence): SequenceFault | null {
  if (phase !== "idle" || !lastFault) return null;
  return (total === null ? !box : index < total) ? lastFault : null;
}
