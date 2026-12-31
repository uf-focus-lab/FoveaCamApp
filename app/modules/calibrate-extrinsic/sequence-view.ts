// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// What the platform sequence strip shows, as plain functions.
// spec: docs/spec/application/calibrate-extrinsic.md#sequence-strip

import type { ConnectorState } from "@lib/connector/types";
import { OUTPUT_OFF } from "@lib/motion-status";
import type { PlatformAngles, PlatformBox, PlatformSequence, SequenceFault, SequenceGrid } from "./contract";
import { serpentine } from "./sequence-plan";

export interface Platform {
  state: "absent" | "present" | "ambiguous";
  name: string;
  title: string;
}

/** The platform is the one accessory that offers `moveTo`. */
export function platformOf({ config, error, peers }: Pick<ConnectorState, "config" | "error" | "peers">): Platform {
  const names = peers.filter(({ commands }) => commands.some(({ name }) => name === "moveTo")).map(({ name }) => name);
  if (names.length === 1) return { state: "present", name: names[0], title: `Platform · ${names[0]}` };
  if (names.length) return { state: "ambiguous", name: names.join(", "), title: `Several accessories offer moveTo: ${names.join(", ")}` };
  return { state: "absent", name: "—", title: error ?? (config.enabled ? "No connected accessory offers moveTo" : "The connector is off") };
}

export interface Blocks {
  /** Why the button does nothing now; null = it works. */
  limits: string | null;
  grid: string | null;
  capture: string | null;
  /** Deleting and fitting samples: a running sequence adds rows, so a click could hit another one. */
  samples: string | null;
}

export function blocks({ platform, sequence, notReady, halted, untracked }: {
  platform: Platform;
  sequence: Pick<PlatformSequence, "phase" | "box">;
  notReady: string | null;
  /** The mirror output is off. */
  halted: boolean;
  /** Cameras without a fresh marker. */
  untracked: readonly string[];
}): Blocks {
  const running = sequence.phase === "idle" ? null : "A sequence is running";
  const start = running ?? notReady ?? (platform.state !== "present" ? platform.title : halted ? OUTPUT_OFF : null);
  return {
    limits: start,
    grid: start ?? (sequence.box ? null : "Find the limits first"),
    // A sample is where the mirrors hold the markers: switched off, they hold none.
    capture: running ?? notReady ?? (halted ? OUTPUT_OFF : null) ?? (untracked.length ? `No marker on ${untracked.join(", ")}` : null),
    samples: running,
  };
}

export interface MapPoint extends PlatformAngles {
  state: "pending" | "current" | "sampled" | "skipped";
  title: string;
}

/** The grid a run with these numbers would walk. */
export const plannedGrid = (box: PlatformBox, cols: number, rows: number): SequenceGrid =>
  ({ cols, rows, points: serpentine(box, cols, rows).map(at => ({ ...at, state: "pending" })) });

const degrees = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(1)}°`;

export function mapPoints({ points }: SequenceGrid, { phase, index }: Pick<PlatformSequence, "phase" | "index">): MapPoint[] {
  return points.map(({ pan, tilt, state, fault }, i) => ({
    pan, tilt,
    state: state === "pending" && phase === "zigzag" && i + 1 === index ? "current" : state,
    title: `${i + 1} · ${degrees(pan)} ${degrees(tilt)}${fault ? ` · ${fault.code} · ${fault.message}` : ""}`,
  }));
}

export const rangeText = (range: readonly [number, number] | undefined): string[] => range ? range.map(degrees) : ["—", "—"];

/** Half the side of the map in degrees: centre and the whole box, with room for the marks. */
export function mapReach(box: PlatformBox | null): number {
  const reach = box ? Math.max(...box.pan.map(Math.abs), ...box.tilt.map(Math.abs)) : 0;
  return (reach || 10) * 1.15;
}

/** What ended the last sequence early; a fault that only ended an arm or skipped a point did not. */
export function endFault({ phase, grid, lastFault, box }: PlatformSequence): SequenceFault | null {
  if (phase !== "idle" || !lastFault) return null;
  return (grid ? grid.points.some(({ state }) => state === "pending") : !box) ? lastFault : null;
}

/** Every point of the grid was visited: the samples are ready for the fit. */
export const gridDone = ({ phase, grid }: Pick<PlatformSequence, "phase" | "grid">): boolean =>
  phase === "idle" && !!grid?.points.length && grid.points.every(({ state }) => state !== "pending");

/** A fault as a line on screen, its code in the tooltip. */
export const inWords = ({ code, message }: SequenceFault): { text: string; title: string } =>
  message ? { text: message.replace(/\.$/, ""), title: `${message} · ${code}` } : { text: code.replaceAll("_", " "), title: code };

/** How a sequence answers the operator's own Stop. */
export const STOPPED: readonly string[] = ["stopped", "cancelled"];
