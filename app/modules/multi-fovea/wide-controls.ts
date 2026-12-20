// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { report } from "@orchestrator/diagnostics";
import type { Camera } from "core/Aravis";
import type { MultiFoveaResult, WideControl, WideControls } from "./contract";

const feature = { fps: "frame_rate", exposureUs: "exposure", gainDb: "gain" } as const;
type Feature = typeof feature[WideControl];

/** Wide exposure for tracked strips: sharp dots on a moving strip, and room
 *  for a 60 Hz frame rate. */
export const MOVING_STRIP_EXPOSURE_US = 8_000;

function read(camera: Camera, key: Feature) {
  try {
    if ((key === "exposure" ? camera.exposure_time_available : camera[`${key}_available`]) === false)
      return null;
    const range = camera[`${key}_range`];
    const value = camera[key];
    if (range.max > range.min && Number.isFinite(value))
      return { value, min: range.min, max: range.max };
  } catch { /* This camera has no such control. */ }
  return null;
}

export class WideCameraControls {
  private readonly undo = new Map<Feature, () => void>();
  private tracking = false;
  private readonly manual = new Set<Feature>();
  constructor(private readonly camera: Camera) {}

  snapshot(): WideControls {
    return {
      fps: read(this.camera, "frame_rate"),
      exposureUs: read(this.camera, "exposure"),
      gainDb: read(this.camera, "gain"),
    };
  }

  set(key: WideControl, value: number): MultiFoveaResult {
    const result = this.apply(key, value);
    if (result.ok) this.manual.add(feature[key]);
    return result;
  }

  trackStrips(active: boolean) {
    if (this.tracking === active) return false;
    this.tracking = active;
    if (!active) {
      this.restore(true);
      return true;
    }
    // Long exposures can clamp the frame rate even when the camera reports 60 Hz.
    const before = read(this.camera, "exposure")?.value;
    for (const key of ["exposureUs", "fps"] as const) {
      const name = feature[key];
      if (this.manual.has(name)) continue;
      const range = read(this.camera, name);
      if (!range) continue;
      const target = key === "exposureUs" ? Math.min(MOVING_STRIP_EXPOSURE_US, range.value) : Math.max(60, range.value);
      const result = this.apply(key, Math.max(range.min, Math.min(range.max, target)));
      if (!result.ok) report("multi-fovea/wide", result.reason, "warning");
    }
    this.keepBrightness(before);
    return true;
  }

  /** Raises the gain by what a shortened exposure took from the image,
   *  as far as the camera allows. */
  private keepBrightness(exposureBefore: number | undefined) {
    const after = read(this.camera, "exposure")?.value;
    const gain = read(this.camera, "gain");
    if (this.manual.has("gain") || !gain || !exposureBefore || !after || after >= exposureBefore) return;
    const target = Math.min(gain.max, gain.value + 20 * Math.log10(exposureBefore / after));
    if (target <= gain.value) return;
    const result = this.apply("gainDb", target);
    if (!result.ok) report("multi-fovea/wide", result.reason, "warning");
  }

  private apply(key: WideControl, value: number): MultiFoveaResult {
    const camera = this.camera;
    const name = feature[key];
    const current = Object.hasOwn(feature, key) && read(camera, name);
    if (!current || !Number.isFinite(value) || value < current.min || value > current.max)
      return { ok: false, reason: "Wide setting outside camera range" };
    try {
      const restore = () => { camera[name] = current.value; };
      let restoreMode: (() => void) | undefined;
      if (name === "frame_rate") {
        const enabled = camera.frame_rate_enable;
        if (!enabled) {
          camera.frame_rate_enable = true;
          restoreMode = () => { camera.frame_rate_enable = enabled; };
        }
      } else if (camera[`${name}_auto_available`]) {
        const auto = `${name}_auto` as const;
        const mode = camera[auto];
        if (mode !== "Off") {
          camera[auto] = "Off";
          restoreMode = () => { camera[auto] = mode; };
        }
      }
      try {
        camera[name] = value;
      } catch (error) {
        restoreMode?.();
        throw error;
      }
      if (!this.undo.has(name)) this.undo.set(name, () => {
        try { restore(); } finally { restoreMode?.(); }
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: String(error) };
    }
  }

  restore(automaticOnly = false) {
    for (const [name, undo] of [...this.undo].reverse()) {
      if (automaticOnly && this.manual.has(name)) continue;
      this.undo.delete(name);
      try { undo(); } catch (error) { report("multi-fovea/wide", "Could not restore camera settings · " + String(error), "warning"); }
    }
    if (!automaticOnly) this.manual.clear();
  }
}
