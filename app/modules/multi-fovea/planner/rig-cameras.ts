// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { setTimeout as sleep } from "node:timers/promises";
import type { Camera } from "core/Aravis";
import { enableHardwareTrigger, FOVEA_READOUT_US, forgetTriggerLines, hasMeasuredFoveaReadout } from "@orchestrator/camera-trigger";
import { cameraSettingsRestored, recordCameraSettings, type CameraSetting } from "@orchestrator/camera-settings";
import type { CameraLease } from "@orchestrator/registry";
import {
  applyTriggeredTiming, exposureMismatch, readoutSpacingUs, readTimingLimits, restoreTiming, snapshotTiming,
} from "@modules/mirror-link/exposure";
import type { Eye } from "./visits";

export type EyeBudget = {
  minPulseUs: number;
  maxPulseUs: number;
  maxFps: number;
  /** Shutter close to the next trigger. */
  readoutUs: number;
  guardUs: number;
};

function readOverlap(camera: Camera): string | null {
  try { return camera.getFeature("TriggerOverlap"); }
  catch { return null; }
}

function requestReadOut(camera: Camera) {
  try { camera.setFeature("TriggerOverlap", "ReadOut"); }
  catch { /* The readback determines which budget is safe. */ }
}

function applyVisitTiming(camera: Camera) {
  const measured = hasMeasuredFoveaReadout(camera);
  // Program overlap while Timed, before TriggerWidth may lock the node.
  if (measured) requestReadOut(camera);
  const timing = applyTriggeredTiming(camera, { pulseUs: 2_000, preferTriggerWidth: true, readoutOverlap: false });
  if (timing.exposure_mode !== "TriggerWidth" || camera.getExposureMode() !== "TriggerWidth" ||
      camera.getFeature("TriggerActivation") !== "LevelHigh")
    throw new Error("Variable pulses need TriggerWidth");
  const overlap = readOverlap(camera);
  return { timing, overlap, measured: measured && overlap === "ReadOut" && camera.frame_rate >= 120 };
}

function visitCameraBudget(range: Camera["exposure_range"],
                           limits: ReturnType<typeof readTimingLimits>, measured: boolean): EyeBudget {
  // A verified 8.25 ms gap between a shutter close and the next trigger
  // preserved mixed 2/5/10/20 ms TriggerWidth pulses.
  const readoutUs = Math.max(measured ? FOVEA_READOUT_US : 12_000, Math.ceil(readoutSpacingUs(limits)));
  return { minPulseUs: range.min, maxPulseUs: range.max, readoutUs, maxFps: limits.frame_rate_max,
    guardUs: measured ? 750 : 2_000 };
}

export function snapshotVisitCamera(camera: Camera) {
  const selector = camera.getFeature("TriggerSelector");
  const line = camera.getFeature("LineSelector");
  if (camera.getFeature("TriggerMode") !== "Off") throw new Error("Camera trigger in use");
  try {
    if (selector !== "FrameStart") {
      camera.setFeature("TriggerSelector", "FrameStart");
      if (camera.getFeature("TriggerMode") !== "Off") throw new Error("FrameStart trigger in use");
    }
    const timing = snapshotTiming(camera);
    try {
      camera.setFeature("LineSelector", "Line2");
      const old = { timing, line, selector, trigger: camera.trigger_source, format: camera.pixel_format,
        gain: camera.gain_available ? camera.gain : undefined,
        auto: camera.gain_auto_available ? camera.gain_auto : undefined,
        mode: camera.getFeature("LineMode"), source: camera.getFeature("LineSource"),
        inverted: camera.getFeatureBool("LineInverter") };
      recordCameraSettings(camera.serial, { ...timing, gain: old.gain, gain_auto: old.auto,
        trigger_source: old.trigger, pixel_format: old.format });
      return old;
    } finally {
      camera.setFeature("LineSelector", line);
    }
  } finally {
    if (selector !== "FrameStart") camera.setFeature("TriggerSelector", selector);
  }
}

export function restoreVisitCamera(camera: Camera, old: ReturnType<typeof snapshotVisitCamera>) {
  const errors: string[] = [];
  const overlap = old.timing.trigger_overlap;
  function restore(write: () => void) {
    try { write(); }
    catch (error) { errors.push(String(error).split("\n")[0]); }
  }
  restore(() => {
    if (camera.exposure_auto !== "Off") camera.exposure_auto = "Off";
    if (camera.getFeature("TriggerSelector") !== "FrameStart") camera.setFeature("TriggerSelector", "FrameStart");
    const triggered = camera.getFeature("TriggerMode") === "On";
    // Blackfly locks TriggerActivation while free running.
    errors.push(...restoreTiming(camera, { ...old.timing,
      trigger_activation: triggered ? old.timing.trigger_activation : null,
      trigger_overlap: readOverlap(camera) !== overlap ? overlap : null }));
  });
  restore(() => camera.clearTriggers());
  restore(() => {
    camera.setFeature("TriggerSelector", "FrameStart");
    camera.trigger_source = old.trigger;
    if (overlap !== null && readOverlap(camera) !== overlap)
      errors.push("TriggerOverlap: restored value did not match readback");
  });
  if (old.selector !== "FrameStart") restore(() => camera.setFeature("TriggerSelector", old.selector));
  restore(() => {
    camera.setFeature("LineSelector", "Line2");
    camera.setFeature("LineSource", old.source);
    camera.setFeatureBool("LineInverter", old.inverted);
    camera.setFeature("LineMode", old.mode);
  });
  restore(() => camera.setFeature("LineSelector", old.line));
  forgetTriggerLines(camera.serial);
  restore(() => {
    if (old.auto !== undefined && camera.gain_auto !== "Off") camera.gain_auto = "Off";
    if (old.gain !== undefined) camera.gain = old.gain;
  });
  restore(() => { if (old.auto !== undefined) camera.gain_auto = old.auto; });
  restore(() => { if (camera.pixel_format !== old.format) camera.pixel_format = old.format; });
  errors.push(...restoreMismatches(camera, old));
  if (errors.length) throw new Error(camera.serial + " not restored: " + errors.join(", "));
  cameraSettingsRestored(camera.serial, VISIT_SETTINGS);
}

const VISIT_SETTINGS: CameraSetting[] = ["exposure_mode", "trigger_activation", "trigger_overlap", "frame_rate_enable",
  "frame_rate", "exposure", "exposure_auto", "gain", "gain_auto", "trigger_source", "pixel_format"];

/** Readback of what restoreVisitCamera wrote, against the snapshot. */
function restoreMismatches(camera: Camera, old: ReturnType<typeof snapshotVisitCamera>) {
  const wrong: string[] = [];
  const check = (name: string, ok: () => boolean) => {
    try { if (!ok()) wrong.push(name); }
    catch (error) { wrong.push(name + ": " + String(error).split("\n")[0]); }
  };
  check("TriggerMode", () => camera.getFeature("TriggerMode") === "Off");
  check("PixelFormat", () => camera.pixel_format === old.format);
  check("ExposureAuto", () => camera.exposure_auto === old.timing.exposure_auto);
  if (old.timing.exposure_auto === "Off")
    check("ExposureTime", () => !exposureMismatch(camera.exposure, old.timing.exposure));
  if (old.auto !== undefined) check("GainAuto", () => camera.gain_auto === old.auto);
  if (old.gain !== undefined && (old.auto === undefined || old.auto === "Off"))
    check("Gain", () => Math.abs(camera.gain - old.gain!) <= 0.1);
  return wrong;
}

export async function primeVisitCameras(leases: Record<Eye, CameraLease>, signal: AbortSignal) {
  // Switching directly from a 33 ms preview can leave the first Blackfly S strobe asserted.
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

export async function armVisitCamera(lease: CameraLease, gainDb?: number) {
  const { camera } = lease;
  const range = camera.exposure_range;
  if (camera.getFeature("TriggerSelector") !== "FrameStart")
    await lease.reconfigure(() => camera.setFeature("TriggerSelector", "FrameStart"));
  const trigger = await enableHardwareTrigger(lease);
  if (trigger.lineInverter) throw new Error(trigger.lineInverter);
  let applied!: ReturnType<typeof applyVisitTiming>;
  let limits!: ReturnType<typeof readTimingLimits>;
  await lease.reconfigure(() => {
    applied = applyVisitTiming(camera);
    if (gainDb !== undefined) {
      if (!camera.gain_available) throw new Error("Camera has no manual gain");
      if (camera.gain_auto_available) camera.gain_auto = "Off";
      camera.gain = gainDb;
    }
    limits = readTimingLimits(camera);
  });
  const { timing, overlap, measured } = applied;
  const budget = visitCameraBudget(range, limits, measured);
  return { budget, limits, timing, serial: camera.serial, model: camera.model, format: camera.pixel_format,
    gain: camera.gain_available ? camera.gain : undefined, overlap };
}
