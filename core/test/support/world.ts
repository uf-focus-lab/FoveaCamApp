// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The virtual core's world: what a test may do to the controller, the wire and
// the host's time besides calling the core. Only for tests that run on it.
// spec: docs/spec/orchestration/virtual-core.md
import { Testing } from "core";

export type Property = "STATE" | "ENABLE" | "SEGMENTS" | "REPEAT" | "TRIGGERS" | "HALT" | "EXPOSURE" | "FAULT";
/** What happens to the next `times` (1) frames that match, `property` and all. */
export type WireRule = {
  /** From the host, its answer, or what the controller sends by itself. */
  frame: "request" | "reply" | "push";
  property?: Property;
  /** `hold`: by `ms`, and up to `jitterMs` more; the replies (or pushes) behind it wait too.
   *  `refuse`: the controller never sees the request, and the host is told `status` (Slew) and `reason`. */
  fate: "drop" | "corrupt" | "hold" | "refuse";
  ms?: number;
  jitterMs?: number;
  status?: number;
  reason?: string;
  times?: number;
  /** Only behind a frame the wire holds. */
  whileHeld?: boolean;
};
/** One frame as it entered the wire; the rest is what its property carries. */
export type LogEntry = {
  atMs: number; atUs: number; frame: WireRule["frame"]; property: string; fate: "pass" | WireRule["fate"]; sequence: number;
  status?: number; lane?: number; first?: number; count?: number; tStart?: number; back?: number; id?: number; kind?: number; seq?: number; value?: number;
};
export type LaneView = { playing: number; tail: number; queued: number; braking: boolean; underruns: number };

const native = (Testing as unknown as { World?: any }).World;
if (!native) throw new Error("this test runs on the virtual core: node core/test/run.mjs <name>");

export const world = {
  /** JavaScript holds its thread for `ms`; everything else goes on. */
  burn: (ms: number): void => native.step(ms),
  /** A camera's strobe after each trigger (null: none; without `fallUs`, for as long as the trigger lasts),
   *  and the readout in which it ignores the next. */
  camera: (cam: "C" | "L" | "R", how: { strobe?: { riseUs: number; fallUs?: number; jitterUs?: number } | null; readoutUs?: number }): void => native.camera(cam, how),
  /** Adds a rule to the wire; the first that matches a frame decides. */
  wire(rule: WireRule) {
    const id: number = native.wire(rule);
    return { hits: (): number => native.wireHits(id), end: (): void => native.wireEnd(id) };
  },
  /** For `ms`: no thread of the host runs; the controller's processor stands still, its interrupts
   *  and all, while its clock runs on; or its main loop alone does. */
  stall: (who: "host" | "controller" | "loop", ms: number): void => native.stall(who, ms),
  /** From now on the controller's clock runs this much faster. */
  skew: (ppm: number): void => native.skew(ppm),
  /** The firmware's own view, now. */
  controller: (): { nowUs: number; enabled: boolean; lanes: [LaneView, LaneView] } => native.controller(),
  /** The controller's true clock, µs, at a host time near now. */
  controllerUs: (hostNs: bigint): number => native.controllerUs(hostNs),
  /** The wire from entry `from` on. */
  log: (from = 0): LogEntry[] => native.log(from),
  /** What a lane's DAC held at controller times, d. */
  played: (lane: 0 | 1, atUs: number[]): { x: number; y: number }[] => native.played(lane, atUs),
};
