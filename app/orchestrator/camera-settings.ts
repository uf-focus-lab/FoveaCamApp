// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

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

const clamp = (v: number, r: { min: number; max: number }) => Math.min(Math.max(v, r.min), r.max);
const firstLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n", 1)[0];

/** Writes recorded settings back to a free-running camera, the exposure mode
 *  first and each auto mode after its value; returns what could not be
 *  written. */
export function restoreCameraSettings(camera: SettingsCamera, s: CameraSettings): string[] {
  const failures: string[] = [];
  const write = (what: string, fn: () => void) => {
    try { fn(); } catch (e) { failures.push(`${what}: ${firstLine(e)}`); }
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
    if (camera.getFeature("TriggerOverlap") !== overlap) camera.setFeature("TriggerOverlap", overlap);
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
    if (camera.pixel_format !== format) camera.pixel_format = format;
  });
  return failures;
}
