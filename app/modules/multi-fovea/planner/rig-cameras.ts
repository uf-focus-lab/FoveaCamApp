// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { setTimeout as sleep } from "node:timers/promises";
import type { Camera } from "core/Aravis";
import { enableHardwareTrigger } from "@orchestrator/camera-trigger";
import type { CameraLease } from "@orchestrator/registry";
import {
  applyTriggeredTiming, exposureMismatch, readoutSpacingUs, readTimingLimits, restoreTiming, snapshotTiming,
} from "@modules/mirror-link/exposure";
import type { Eye } from "./rig";
import type { EyeBudget } from "./schedule";

const eyeNames = ["L", "R"] as const;
const measuredTimedUs = 10_000;

function measuredReadoutCamera(camera: Camera) {
  return camera.model === "Blackfly S BFS-U3-16S2C" &&
    (camera.serial === "24044020" || camera.serial === "24155467") &&
    camera.pixel_format === "BayerRG12p" &&
    camera.getFeatureInt("Width") === 1440 && camera.getFeatureInt("Height") === 1080;
}

function readOverlap(camera: Camera): string | null {
  try { return camera.getFeature("TriggerOverlap"); }
  catch { return null; }
}

function requestReadOut(camera: Camera) {
  try { camera.setFeature("TriggerOverlap", "ReadOut"); }
  catch { /* The readback determines which budget is safe. */ }
}

function applyVisitTiming(camera: Camera, timedUs?: number) {
  const variable = timedUs === undefined;
  const measured = measuredReadoutCamera(camera);
  // Program overlap while Timed, before TriggerWidth may lock the node.
  if (measured && variable) requestReadOut(camera);
  const timing = applyTriggeredTiming(camera, {
    pulseUs: timedUs ?? 2_000, preferTriggerWidth: variable, readoutOverlap: false,
  });
  if (measured && !variable) requestReadOut(camera);
  const mode = variable ? "TriggerWidth" : "Timed";
  const activation = variable ? "LevelHigh" : "RisingEdge";
  if (timing.exposure_mode !== mode || camera.getExposureMode() !== mode ||
      camera.getFeature("TriggerActivation") !== activation)
    throw new Error(variable ? "Variable pulses need TriggerWidth" : "Camera refused Timed exposure");
  // The verified 10 ms setting reads back 9,999 µs on both sensors.
  if (!variable && !(Math.abs(timing.exposure_us - timedUs) <= 2))
    throw new Error("Camera refused 10 ms Timed exposure");
  const overlap = readOverlap(camera);
  return { timing, overlap, measured: measured && overlap === "ReadOut" && camera.frame_rate >= 120 };
}

function visitCameraBudget(range: Camera["exposure_range"],
                           limits: ReturnType<typeof readTimingLimits>, measured: boolean,
                           timedUs?: number): EyeBudget {
  // A verified 8.25 ms gap between a shutter close and the next trigger
  // preserved mixed 2/5/10/20 ms TriggerWidth pulses. Timed + ReadOut
  // preserved 10 ms exposures at 14 ms trigger spacing.
  const readoutUs = Math.max(measured ? 8_250 : 12_000, Math.ceil(readoutSpacingUs(limits)));
  return { minPulseUs: range.min, maxPulseUs: range.max, readoutUs, maxFps: limits.frame_rate_max,
    guardUs: timedUs !== undefined ? 4_500 : measured ? 750 : 2_000, overlap: timedUs !== undefined, timedUs };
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
      return { timing, line, selector, trigger: camera.trigger_source,
        gain: camera.gain_available ? camera.gain : undefined,
        auto: camera.gain_auto_available ? camera.gain_auto : undefined,
        mode: camera.getFeature("LineMode"), source: camera.getFeature("LineSource"),
        inverted: camera.getFeatureBool("LineInverter") };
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
  restore(() => {
    if (old.auto !== undefined && camera.gain_auto !== "Off") camera.gain_auto = "Off";
    if (old.gain !== undefined) camera.gain = old.gain;
  });
  restore(() => { if (old.auto !== undefined) camera.gain_auto = old.auto; });
  if (errors.length) throw new Error(errors.join(", "));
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
  const { timing, overlap, measured: timedSupported } = applied;
  const format = camera.pixel_format;
  const budget = visitCameraBudget(range, limits, timedSupported);
  return { budget, limits, timing, serial: camera.serial, model: camera.model, format,
    gain: camera.gain_available ? camera.gain : undefined, overlap, timedSupported, calibration: camera.clockCalibration };
}

/** Switch the exposure mode of an armed pair after all triggers have drained. */
export async function rearmVisitCameras(leases: Record<Eye, CameraLease>, timedUs?: number): Promise<Record<Eye, EyeBudget>> {
  if (timedUs !== undefined && timedUs !== measuredTimedUs)
    throw new Error("Calibrated Timed exposure needs a 10 ms pulse");
  const snapshots = eyeNames.map(eye => {
    const { camera } = leases[eye];
    if (camera.getFeature("TriggerSelector") !== "FrameStart" || camera.getFeature("TriggerMode") !== "On")
      throw new Error(eye + " camera is not armed");
    const old = snapshotTiming(camera);
    if (!measuredReadoutCamera(camera) || old.trigger_overlap !== "ReadOut" || !(old.frame_rate >= 120))
      throw new Error(eye + " camera has no calibrated readout timing");
    return { eye, old, range: camera.exposure_range };
  });
  const budgets = {} as Record<Eye, EyeBudget>;
  const attempted = [];
  try {
    for (const snapshot of snapshots) {
      const { eye, range, old } = snapshot;
      const lease = leases[eye];
      const { camera } = lease;
      attempted.push(snapshot);
      await lease.reconfigure(() => {
        // The sensor can carry the last Timed exposure into its first
        // TriggerWidth frame. Reduce that prior exposure before switching.
        if (timedUs === undefined && old.exposure_mode === "Timed") {
          camera.exposure = 1_000;
          if (exposureMismatch(camera.exposure, 1_000)) throw new Error(eye + " camera refused short Timed exposure");
        }
        if (!applyVisitTiming(camera, timedUs).measured)
          throw new Error(eye + " camera refused calibrated ReadOut timing");
        budgets[eye] = visitCameraBudget(range, readTimingLimits(camera), true, timedUs);
      });
    }
    return budgets;
  } catch (error) {
    const rollback = await Promise.allSettled(attempted.map(({ eye, old }) => {
      const lease = leases[eye];
      return lease.reconfigure(() => {
        if (old.exposure_mode === "TriggerWidth" && readOverlap(lease.camera) !== old.trigger_overlap)
          requestReadOut(lease.camera);
        const errors = restoreTiming(lease.camera, { ...old,
          trigger_overlap: readOverlap(lease.camera) === old.trigger_overlap ? null : old.trigger_overlap });
        const actual = snapshotTiming(lease.camera);
        if (actual.exposure_mode !== old.exposure_mode || actual.trigger_activation !== old.trigger_activation ||
            actual.trigger_overlap !== old.trigger_overlap || actual.frame_rate_enable !== old.frame_rate_enable ||
            actual.exposure_auto !== old.exposure_auto ||
            (old.exposure_mode === "Timed" && !(Math.abs(actual.exposure - old.exposure) <= 2)))
          errors.push("restored exposure timing did not match readback");
        if (errors.length) throw new Error(eye + ": " + errors.join(", "));
      });
    }));
    const failures = rollback.filter(item => item.status === "rejected").map(item => item.reason);
    if (failures.length) throw new AggregateError([error, ...failures], "Unable to restore camera timing");
    throw error;
  }
}
