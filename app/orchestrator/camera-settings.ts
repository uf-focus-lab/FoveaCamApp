// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import type { Eye } from "@lib/eyes";
import type { CameraValueKey } from "@lib/orchestrator/camera-contract";
import { errorLine } from "@lib/util/errors";
import { setTimeout as sleep } from "node:timers/promises";
import {
  applyTriggeredTiming, exposureMismatch, readoutSpacingUs, readTimingLimits, snapshotTiming, triggeredLimits, UNKNOWN_LIMITS,
  type TimingLimits, type TriggeredTiming,
} from "@lib/camera-timing";
import { armTrigger, disarmTrigger, FOVEA_READOUT_US, hasMeasuredFoveaReadout } from "./camera-trigger.js";
import { readGeometry } from "./camera-geometry.js";
import type { CameraLease } from "./registry.js";

/** Camera settings as the camera had them before an app overrode them. */
export type CameraSettings = {
  exposure_mode?: string | null;
  trigger_activation?: string | null;
  trigger_overlap?: string | null;
  frame_rate_enable?: boolean;
  frame_rate?: number;
  exposure?: number;
  exposure_auto?: "Off" | "Once" | "Continuous";
  gain?: number;
  gain_auto?: "Off" | "Once" | "Continuous";
  trigger_source?: string;
  pixel_format?: string;
};
export type CameraSetting = keyof CameraSettings;

export type SettingsCamera = {
  readonly serial: string;
  exposure: number;
  readonly exposure_range: { min: number; max: number };
  exposure_auto: "Off" | "Once" | "Continuous";
  frame_rate_enable: boolean;
  frame_rate: number;
  readonly frame_rate_range: { min: number; max: number };
  gain: number;
  readonly gain_range: { min: number; max: number };
  gain_auto: "Off" | "Once" | "Continuous";
  trigger_source: string;
  pixel_format: string;
  setExposureMode(mode: string): boolean;
  getFeature(name: string): string;
  setFeature(name: string, value: string): void;
};

/** Keeps the recorded settings past a crash; the registry writes them back
 *  when it next opens the camera. */
export type CameraSettingsMemory = {
  remember(serial: string, settings: CameraSettings): void;
  forget(serial: string): void;
};

const recorded = new Map<string, CameraSettings>();
let memory: CameraSettingsMemory = { remember() {}, forget() {} };

export function keepCameraSettings(next: CameraSettingsMemory): void {
  memory = next;
}

/** Records settings an app is about to override. A setting already recorded
 *  keeps its first value: that is the camera's own. */
export function recordCameraSettings(serial: string, settings: CameraSettings): void {
  const own = Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined)) as CameraSettings;
  const merged = { ...own, ...recorded.get(serial) };
  recorded.set(serial, merged);
  try { memory.remember(serial, merged); } catch { /* best effort */ }
}

/** Drops settings their app has written back. */
export function cameraSettingsRestored(serial: string, settings: readonly CameraSetting[]): void {
  const held = recorded.get(serial);
  if (!held) return;
  for (const setting of settings) delete held[setting];
  try {
    if (Object.keys(held).length) memory.remember(serial, held);
    else {
      recorded.delete(serial);
      memory.forget(serial);
    }
  } catch { /* best effort */ }
}

export function recordedCameraSettings(serial: string): CameraSettings | undefined {
  const held = recorded.get(serial);
  return held && { ...held };
}

const owned = new Set<{ serial: string; keys: readonly CameraValueKey[] }>();

/** Until the returned call, the app has controls of its own for these values: the operator sets them there alone. */
export function ownCameraValues(serial: string, keys: readonly CameraValueKey[]): () => void {
  const entry = { serial, keys };
  owned.add(entry);
  return () => void owned.delete(entry);
}
export const ownsCameraValue = (serial: string, key: CameraValueKey): boolean =>
  [...owned].some((entry) => entry.serial === serial && entry.keys.includes(key));

/** Whether a run overrides this value now; the camera's own is written back after it. */
export const holdsCameraValue = (serial: string, key: CameraValueKey): boolean => recorded.get(serial)?.[key] !== undefined;

/** What is timed by the exposure of a fovea pair, which is one value for both meanwhile, set by hand:
 *  `change` makes the change `write` together with what depends on it. */
export type ExposureFollower = { name: string; change: <T>(write: () => T) => Promise<T> };
const followed = new Map<string, ExposureFollower>();

/** Until the returned call, the exposure of these cameras is changed through the follower alone. */
export function followExposure(serials: readonly string[], follower: ExposureFollower): () => void {
  for (const serial of serials) followed.set(serial, follower);
  return () => { for (const serial of serials) if (followed.get(serial) === follower) followed.delete(serial); };
}
export const exposureFollower = (serial: string): ExposureFollower | undefined => followed.get(serial);

const clamp = (v: number, r: { min: number; max: number }) => Math.min(Math.max(v, r.min), r.max);

/** Writes recorded settings back to a free-running camera, the exposure mode
 *  first and each auto mode after its value; returns what could not be
 *  written. */
export function restoreCameraSettings(camera: SettingsCamera, s: CameraSettings): string[] {
  const failures: string[] = [];
  const write = (what: string, fn: () => void) => {
    try { fn(); } catch (e) { failures.push(`${what}: ${errorLine(e)}`); }
  };
  const mode = s.exposure_mode;
  if (mode != null)
    write("ExposureMode", () => { if (!camera.setExposureMode(mode)) camera.setFeature("ExposureMode", mode); });
  const triggered = (() => { try { return camera.getFeature("TriggerMode") === "On"; } catch { return false; } })();
  // Free-running Blackfly cameras lock TriggerActivation; arming a trigger sets it again.
  const activation = s.trigger_activation;
  if (activation != null && triggered) write("TriggerActivation", () => camera.setFeature("TriggerActivation", activation));
  const overlap = s.trigger_overlap;
  if (overlap != null) write("TriggerOverlap", () => {
    if (camera.getFeature("TriggerOverlap") === overlap) return;
    // "Off" is on offer only while a trigger is armed.
    if (!triggered) camera.setFeature("TriggerMode", "On");
    try { camera.setFeature("TriggerOverlap", overlap); }
    finally { if (!triggered) camera.setFeature("TriggerMode", "Off"); }
  });
  const exposure = s.exposure;
  const autoExposure = s.exposure_auto;
  if (exposure !== undefined || autoExposure !== undefined)
    write("exposure_auto", () => { if (camera.exposure_auto !== "Off") camera.exposure_auto = "Off"; });
  if (exposure !== undefined) write("exposure", () => { camera.exposure = clamp(exposure, camera.exposure_range); });
  const rate = s.frame_rate;
  if (rate !== undefined) write("frame_rate", () => { camera.frame_rate = clamp(rate, camera.frame_rate_range); });
  const rateEnable = s.frame_rate_enable;
  if (rateEnable !== undefined) write("frame_rate_enable", () => { camera.frame_rate_enable = rateEnable; });
  if (exposure !== undefined) write("exposure", () => { camera.exposure = clamp(exposure, camera.exposure_range); });
  if (autoExposure !== undefined) write("exposure_auto", () => { camera.exposure_auto = autoExposure; });
  const gain = s.gain;
  const autoGain = s.gain_auto;
  if (gain !== undefined) write("gain", () => {
    if (camera.gain_auto !== "Off") camera.gain_auto = "Off";
    camera.gain = clamp(gain, camera.gain_range);
  });
  if (autoGain !== undefined) write("gain_auto", () => { camera.gain_auto = autoGain; });
  const source = s.trigger_source;
  if (source !== undefined) write("trigger_source", () => { camera.trigger_source = source; });
  const format = s.pixel_format;
  if (format !== undefined) write("pixel_format", () => {
    if (camera.pixel_format === format) return;
    camera.pixel_format = format;
    readGeometry(camera as SettingsCamera & Pick<CameraLease["camera"], "getFeatureInt">);
  });
  return failures;
}

type Check = [name: string, ok: () => boolean];

/** The names of the checks that fail or cannot be read. */
function unlike(checks: Check[]): string[] {
  return checks.flatMap(([name, ok]) => {
    try { return ok() ? [] : [name]; } catch (error) { return [`${name}: ${errorLine(error)}`]; }
  });
}

/** Whether the camera's exposure and gain are the held ones; a value under an auto mode is not compared. */
const exposureChecks = (camera: CameraLease["camera"], held: CameraSettings): Check[] => [
  ["ExposureAuto", () => camera.exposure_auto === held.exposure_auto],
  ["ExposureTime", () => held.exposure_auto !== "Off" || !exposureMismatch(camera.exposure, held.exposure!)],
  ["GainAuto", () => held.gain_auto === undefined || camera.gain_auto === held.gain_auto],
  ["Gain", () => held.gain === undefined || (held.gain_auto ?? "Off") !== "Off" || Math.abs(camera.gain - held.gain) <= 0.1],
];

// --- exposure hold ---------------------------------------------------------------

const EXPOSURE_SETTINGS = ["exposure_mode", "frame_rate_enable", "frame_rate", "exposure", "exposure_auto", "gain", "gain_auto"] as const satisfies readonly CameraSetting[];
/** Part of the frame period an exposure may take. */
const EXPOSED = 0.95;

export interface ExposureHold {
  /** Fixes exposure and gain; the frame rate gives way to a long exposure, or is what `rate` picks of the
   *  range that exposure leaves. Resolves once every new frame has them. */
  set(exposureUs: number, gainDb: number, rate?: (range: { min: number; max: number }) => number | undefined): Promise<void>;
  /** Writes the held settings back; returns what did not land. */
  restore(): Promise<string[]>;
}

/** Holds the exposure settings of a free-running camera as they are now, until `restore`. */
export function holdExposure({ camera, reconfigure }: Pick<CameraLease, "camera" | "reconfigure">): ExposureHold {
  if (camera.getFeature("TriggerMode") !== "Off") throw new Error(`Camera ${camera.serial} is hardware-triggered`);
  const all = readSettings(camera), held = Object.fromEntries(EXPOSURE_SETTINGS.map(name => [name, all[name]])) as CameraSettings;
  recordCameraSettings(camera.serial, held);
  return {
    async set(exposureUs, gainDb, rate) {
      const inFlightMs = 2_000 / Math.max(1, camera.frame_rate);
      await reconfigure(() => {
        if (camera.getExposureMode() !== "Timed" && !camera.setExposureMode("Timed")) throw new Error(`Camera ${camera.serial} refused timed exposure`);
        if (camera.exposure_auto !== "Off") camera.exposure_auto = "Off";
        if (camera.gain_auto_available && camera.gain_auto !== "Off") camera.gain_auto = "Off";
        const slow = () => { if (held.frame_rate) camera.frame_rate = clamp(Math.min(held.frame_rate, (EXPOSED * 1e6) / exposureUs), camera.frame_rate_range); };
        slow();
        camera.exposure = clamp(exposureUs, camera.exposure_range);
        const fps = rate?.(camera.frame_rate_range);
        if (fps === undefined) slow();
        else {
          camera.frame_rate_enable = true;
          camera.frame_rate = fps;
        }
        if (camera.gain_available) camera.gain = clamp(gainDb, camera.gain_range);
        if (exposureMismatch(camera.exposure, exposureUs)) throw new Error(`Camera ${camera.serial} refused an exposure of ${Math.round(exposureUs)} µs`);
      });
      await sleep(inFlightMs + 2_000 / Math.max(1, camera.frame_rate));
    },
    async restore() {
      const failures: string[] = [];
      try {
        await reconfigure(() => { failures.push(...restoreCameraSettings(camera, held)); });
      } catch (error) { failures.push(errorLine(error)); }
      failures.push(...unlike([
        ["ExposureMode", () => held.exposure_mode == null || camera.getFeature("ExposureMode") === held.exposure_mode],
        ["FrameRateEnable", () => camera.frame_rate_enable === held.frame_rate_enable],
        ...exposureChecks(camera, held),
      ]));
      if (!failures.length) cameraSettingsRestored(camera.serial, EXPOSURE_SETTINGS);
      return failures;
    },
  };
}

// --- triggered hold ------------------------------------------------------------

const HELD_SETTINGS: CameraSetting[] = ["exposure_mode", "trigger_activation", "trigger_overlap", "frame_rate_enable",
  "frame_rate", "exposure", "exposure_auto", "gain", "gain_auto", "trigger_source", "pixel_format"];

function readSettings(camera: CameraLease["camera"]): CameraSettings {
  return {
    ...snapshotTiming(camera),
    gain: camera.gain_available ? camera.gain : undefined,
    gain_auto: camera.gain_auto_available ? camera.gain_auto : undefined,
    trigger_source: camera.trigger_source,
    pixel_format: camera.pixel_format,
  };
}

/** What a triggered hold's restore left different from the held settings. */
const readbackMismatches = (camera: CameraLease["camera"], held: CameraSettings) => unlike([
  ["TriggerMode", () => camera.getFeature("TriggerMode") === "Off"],
  ["PixelFormat", () => camera.pixel_format === held.pixel_format],
  ...exposureChecks(camera, held),
]);

export type ArmOptions = {
  /** Fail unless the pulse is the exposure (TriggerWidth, level high). */
  requireTriggerWidth?: boolean;
  /** Allow readout to overlap the next exposure (default true). */
  readoutOverlap?: boolean;
  gainDb?: number;
  /** Runs in the arming reconfigure, before the triggered timing. */
  configure?(camera: CameraLease["camera"]): void;
};

export interface TriggeredHold {
  /** Hardware trigger on (once) → triggered timing; `limits(side)` reads
   *  back the armed camera's limits. */
  arm(side: Eye, pulseUs: number, opts?: ArmOptions): Promise<TriggeredTiming>;
  limits(side: Eye): TimingLimits;
  /** Writes the held settings back, trigger off, and reads them back;
   *  returns what did not land. */
  restore(): Promise<string[]>;
  /** `restore`, throwing "Cameras not restored" with what did not land. */
  restoreOrThrow(): Promise<void>;
}

/** Holds the fovea cameras' settings as they are now; arms them for hardware
 *  triggers and restores them as they were. */
export function holdTriggeredCameras(leases: Partial<Record<Eye, CameraLease>>): TriggeredHold {
  const held: Partial<Record<Eye, CameraSettings>> = {};
  const triggered = new Set<Eye>();
  const limits: Record<Eye, TimingLimits> = { L: UNKNOWN_LIMITS, R: UNKNOWN_LIMITS };
  for (const side of ["L", "R"] as const) {
    const camera = leases[side]?.camera;
    if (!camera) continue;
    if (camera.getFeature("TriggerSelector") !== "FrameStart") camera.setFeature("TriggerSelector", "FrameStart");
    if (camera.getFeature("TriggerMode") !== "Off") throw new Error(`${side} camera trigger in use`);
    held[side] = readSettings(camera);
    recordCameraSettings(camera.serial, held[side]);
  }
  const hold: TriggeredHold = {
    async arm(side, pulseUs, opts = {}) {
      const lease = leases[side];
      if (!lease || !held[side]) throw new Error(`${side} camera not held`);
      const { camera } = lease;
      if (!triggered.has(side)) {
        triggered.add(side);
        const { lineInverter } = await armTrigger(lease);
        if (lineInverter) throw new Error(`Strobe LineInverter not written: ${lineInverter}`);
      }
      let timing!: TriggeredTiming;
      await lease.reconfigure(() => {
        opts.configure?.(camera);
        timing = applyTriggeredTiming(camera, {
          pulseUs, preferTriggerWidth: true, readoutOverlap: opts.readoutOverlap ?? true,
        });
        if (opts.requireTriggerWidth && (timing.exposure_mode !== "TriggerWidth" ||
            camera.getFeature("TriggerActivation") !== "LevelHigh"))
          throw new Error("Variable pulses need TriggerWidth");
        if (opts.gainDb !== undefined) {
          if (!camera.gain_available) throw new Error("Camera has no manual gain");
          if (camera.gain_auto_available) camera.gain_auto = "Off";
          camera.gain = opts.gainDb;
        }
        limits[side] = triggeredLimits(readTimingLimits(camera), timing);
      });
      return timing;
    },
    limits: side => limits[side],
    async restore() {
      const failures: string[] = [];
      for (const side of ["L", "R"] as const) {
        const settings = held[side];
        const lease = leases[side];
        if (!settings || !lease) continue;
        delete held[side];
        limits[side] = UNKNOWN_LIMITS;
        const { camera } = lease;
        const note = (what: string[]) => failures.push(...what.map(f => `${side} ${f}`));
        try {
          // Blackfly S rejects TriggerMode=Off while ExposureMode is TriggerWidth.
          await lease.reconfigure(() => void note(restoreCameraSettings(camera, settings)));
        } catch (e) { note([`restore: ${errorLine(e)}`]); }
        if (triggered.delete(side)) {
          try { await disarmTrigger(lease); }
          catch (e) { note([`trigger off: ${errorLine(e)}`]); }
        }
        const wrong = readbackMismatches(camera, settings);
        note(wrong);
        if (!wrong.length) cameraSettingsRestored(camera.serial, HELD_SETTINGS);
      }
      return failures;
    },
    async restoreOrThrow() {
      const failures = await hold.restore();
      if (failures.length) throw new Error("Cameras not restored: " + failures.join(", "));
    },
  };
  return hold;
}

// --- variable-pulse visits ------------------------------------------------------

export type EyeBudget = {
  minPulseUs: number;
  maxPulseUs: number;
  maxFps: number;
  /** Shutter close to the next trigger. */
  readoutUs: number;
  guardUs: number;
};

/** Steps the held cameras through a short Timed exposure: switching directly
 *  from a 33 ms preview can leave the first Blackfly S strobe asserted. */
export async function primeVisitCameras(leases: Record<Eye, CameraLease>, signal: AbortSignal) {
  const exposureUs = 1_000;
  for (const eye of ["L", "R"] as const) {
    signal.throwIfAborted();
    const lease = leases[eye];
    await lease.reconfigure(() => {
      const { camera } = lease;
      if (camera.getExposureMode() !== "Timed" && !camera.setExposureMode("Timed"))
        throw new Error(eye + " camera refused Timed preview");
      if (camera.exposure_auto !== "Off") camera.exposure_auto = "Off";
      camera.exposure = exposureUs;
      if (exposureMismatch(camera.exposure, exposureUs))
        throw new Error(eye + " camera refused short preview exposure");
    });
  }
  await sleep(300, undefined, { signal });
}

/** Primes the held fovea cameras, then arms L and R for visits. */
export async function armVisitCameras(hold: TriggeredHold, leases: Record<Eye, CameraLease>, signal: AbortSignal,
                                      gainDb: Partial<Record<Eye, number>> = {}) {
  await primeVisitCameras(leases, signal);
  signal.throwIfAborted();
  const L = await armVisitCamera(hold, leases.L, "L", gainDb.L);
  signal.throwIfAborted();
  const R = await armVisitCamera(hold, leases.R, "R", gainDb.R);
  signal.throwIfAborted();
  return { L, R };
}

/** Arms `side` for variable TriggerWidth pulses and names its pulse budget.
 *  A measured fovea readout with overlap on ReadOut earns the tight spacing. */
export async function armVisitCamera(hold: TriggeredHold, lease: CameraLease, side: Eye, gainDb?: number) {
  const { camera } = lease;
  const measured = hasMeasuredFoveaReadout(camera);
  await hold.arm(side, 2_000, {
    requireTriggerWidth: true, readoutOverlap: false, gainDb,
    // Overlap is programmed while Timed, before TriggerWidth may lock the node.
    configure: () => { if (measured) try { camera.setFeature("TriggerOverlap", "ReadOut"); } catch { /* read back below */ } },
  });
  let overlap: string | null = null;
  try { overlap = camera.getFeature("TriggerOverlap"); } catch { /* no such node */ }
  const tight = measured && overlap === "ReadOut" && camera.frame_rate >= 120;
  const limits = hold.limits(side);
  // A verified 8.25 ms gap between a shutter close and the next trigger
  // preserved mixed 2/5/10/20 ms TriggerWidth pulses.
  const budget: EyeBudget = {
    minPulseUs: camera.exposure_range.min, maxPulseUs: camera.exposure_range.max,
    readoutUs: Math.max(tight ? FOVEA_READOUT_US : 12_000, Math.ceil(readoutSpacingUs(limits))),
    maxFps: limits.frame_rate_max, guardUs: tight ? 750 : 2_000,
  };
  return { budget, limits, serial: camera.serial, model: camera.model, format: camera.pixel_format,
    gain: camera.gain_available ? camera.gain : undefined, overlap };
}
