// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, vi } from "vitest";
import { calibrateDynamics } from "@modules/calibrate-dynamics/contract";
import type { StepId } from "@modules/calibrate-dynamics/procedure";
import type { LiveSettings, VoltagePair } from "@modules/calibrate-dynamics/study";
import type { ResourceSessionDefinition } from "@orchestrator/resource-session";
import type { TelemetryOf } from "@lib/orchestrator/protocol";

vi.mock("@orchestrator/store-hub", () => ({ read: async () => null, update: async () => {} }));
vi.mock("@orchestrator/resource-session", () => ({
  defineResourceSession: (_name: string, _contract: unknown, build: Function) => build,
}));
// The "hardware" here is the simulator too, so saving runs as it would on a rig.
const simRigs = vi.hoisted(() => ({ options: {} as Record<string, unknown>, opened: [] as unknown[] }));
vi.mock("@modules/calibrate-dynamics/hardware-rig", async () => {
  const { openSimRig } = await import("@modules/calibrate-dynamics/sim-rig");
  return { openHardwareRig: async (s: LiveSettings) => {
    const rig = await openSimRig(s, { fault: s.simFault, width: 256, height: 192, ...simRigs.options });
    simRigs.opened.push(rig);
    return rig;
  } };
});
const written = vi.hoisted(() => [] as unknown[]);
vi.mock("@orchestrator/controller-calibration", () => ({
  saveToController: async (records: unknown[]) => { written.push(...records); return "saved"; },
}));

import calibrateDynamicsSession from "@modules/calibrate-dynamics/session";
import { openSimRig, type SimOptions } from "@modules/calibrate-dynamics/sim-rig";
import type { Rig } from "@modules/calibrate-dynamics/rig";
import { inlineFrameWork } from "@modules/calibrate-dynamics/frame-work";

/** What the session wrote to the controller. */
export const saved = written;

export const base: LiveSettings = { source: "rig", study: "quick", eye: "L", autoAlign: true, hz: 1000, dutyPct: 1,
  thresholdPct: 12, amplitudeV: 0.5, gainDb: 0 };

/** The session of Mirror Dynamics on a simulated rig, with its telemetry as the window would hold it. */
export function harness(settings: Partial<LiveSettings> = {}, sim: SimOptions = {}, frameWork: typeof inlineFrameWork = inlineFrameWork) {
  const state = { ...calibrateDynamics.telemetry };
  const frames = new Set<string>();
  const cleanups: Array<() => Promise<void>> = [];
  const fake = {
    resetTelemetry() { Object.assign(state, calibrateDynamics.telemetry); },
    telemetry(patch: Partial<TelemetryOf<typeof calibrateDynamics>>) { Object.assign(state, patch); },
    frame(name: string) { frames.add(name); },
  };
  simRigs.options = sim;
  simRigs.opened.length = 0;
  const rigs = simRigs.opened as (Rig & { holds: VoltagePair[] })[];
  const make = calibrateDynamicsSession(s => openSimRig(s, { fault: s.simFault, width: 256, height: 192, ...sim }),
    frameWork) as
    unknown as (session: typeof fake) => ResourceSessionDefinition<typeof calibrateDynamics>;
  const def = make(fake);
  def.activate({ defer: cb => cleanups.push(async () => { await cb(); }) } as Parameters<typeof def.activate>[0], {} as never);
  def.commands.prepare({ ...base, ...settings }, {} as never);
  const until = (step: StepId, state2: "passed" | "failed") =>
    vi.waitFor(() => expect(state.steps[step], JSON.stringify({ steps: state.steps, message: state.message,
      pattern: state.pattern && Object.values(state.pattern.eyes).map(v => [v?.verdict, v?.unresolved, v?.sweep, v?.matched, v?.expected]),
      axes: state.axes && Object.values(state.axes.eyes).map(v => v?.verdict),
      aim: state.aim && { search: state.aim.search, pose: state.aim.pose, L: state.aim.views.L?.rejection, C: state.aim.views.C?.rejection } })).toBe(state2), { timeout: 120_000, interval: 20 });
  const command = <K extends "advance" | "retry" | "rerun" | "stop" | "save" | "choose">(name: K, arg?: unknown) =>
    (def.commands[name] as (a: unknown, c: never) => unknown)(arg, {} as never);
  return { state, frames, def, until, command, rigs, dispose: async () => { for (const cb of cleanups.reverse()) await cb(); } };
}

/** The rig's dot: half its light within 7 px, a tenth past 40 px. */
export const RIG_PSF = { psf: [{ sigmaPx: 2.6, share: 0.5 }, { sigmaPx: 6, share: 0.3 }, { sigmaPx: 16, share: 0.2 }], brightness: 14 };
