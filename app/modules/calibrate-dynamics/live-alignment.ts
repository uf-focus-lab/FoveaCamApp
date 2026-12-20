// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import type { Point2d } from "core/Geometry";
import { pixelFormatSpec } from "../../../docs/schema/pixel-formats";
import { resolveBaseline } from "@lib/calibration-data";
import { inverseTriangulate } from "@lib/stereo";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { PipeBroker } from "@orchestrator/pipe-session";
import { rawPipeSpec, type RawPipeRegistry } from "@orchestrator/raw-pipe";
import type { CameraLease } from "@orchestrator/registry";
import { cameraSettingsRestored, recordCameraSettings } from "@orchestrator/camera-settings";
import type { VisionShmReader } from "@orchestrator/vision-shm-reader";
import { readerAddonPath } from "@orchestrator/vision-worker-host";
import { exposureMismatch, restoreTiming, snapshotTiming } from "../mirror-link/exposure";
import { checkEnvelope, checkPoseWithin } from "./aim";
import { detectSpots, type Spot } from "./analysis";
import type { LiveEye, LiveSettings, VoltagePair } from "./study";
import type { DynamicsRaster } from "./types";

const frameCount = 5;

export type WideLed = Spot & { width: number; height: number };

/** The wide frames hold no single flashing LED: none flashes clearly,
 *  several do (each a candidate), or so much of the scene changes that no
 *  flash stands out. `detail` carries the measured contrast. */
export class WideMiss extends Error {
  constructor(message: string, readonly rejection: "none" | "multiple" | "busy", readonly candidates: Point2d[],
              public detail: string) {
    super(message);
  }
}

/**
 * Reject stationary highlights by differencing fresh frames. The short
 * shutter catches some PWM flashes and misses others at the same sensor row.
 */
export function findWideLed(frames: readonly DynamicsRaster[]): WideLed {
  if (frames.length !== frameCount) throw new Error("Wide LED alignment needs five fresh frames");
  const { width, height, max } = frames[0];
  const n = width * height;
  if (!(width >= 8 && height >= 8 && max > 0) || frames.some(frame =>
    frame.width !== width || frame.height !== height || frame.max !== max || frame.pixels.length !== n))
    throw new Error("Wide camera geometry changed during LED alignment");

  const delta = new Uint16Array(n);
  const rasters = frames.map(frame => frame.pixels);
  let peakDelta = 0;
  for (let i = 0; i < n; i++) {
    let hi = 0, lo = max;
    for (const pixels of rasters) {
      const value = pixels[i];
      if (value > hi) hi = value;
      if (value < lo) lo = value;
    }
    delta[i] = hi - lo;
    if (delta[i] > peakDelta) peakDelta = delta[i];
  }
  const background: number[] = [];
  for (let y = 0; y < height; y += 7)
    for (let x = 0; x < width; x += 7) background.push(delta[y * width + x]);
  background.sort((a, b) => a - b);
  // Odd stride samples every Bayer phase. Ignore isolated bright outliers in small crops.
  const noise = background[Math.min(background.length - 3, Math.floor(background.length * 0.99))];
  const threshold = Math.max(5, 0.003 * max, 2.25 * noise + 2);
  const detail = `peak change ${peakDelta}/${max} · scene noise ${noise} · required contrast ${Math.ceil(threshold)}`;
  if (threshold >= max) throw new WideMiss("Wide field varies too much to isolate the LED", "busy", [], detail);
  const candidates = detectSpots({ width, height, max, pixels: delta }, 100 * threshold / max);
  if (candidates.length > 512) throw new WideMiss("Too many changing regions in the wide view", "busy", [], detail);
  const spots: Spot[] = [];
  for (const spot of candidates) {
    if (spot.rejection === "edge") continue;
    const x = Math.round(spot.x), y = Math.round(spot.y);
    if (x < 6 || y < 6 || x >= width - 6 || y >= height - 6) continue;
    // A small source should be localized relative to surrounding pixels. Use
    // the same active core for each frame so sensor color and ambient cancel.
    const core: number[] = [];
    const halo: number[] = [];
    let near = 0, surround = 0, boundary = false;
    const radius = Math.min(10, x, y, width - 1 - x, height - 1 - y);
    for (let v = -radius; v <= radius; v++) {
      for (let u = -radius; u <= radius; u++) {
        const index = (y + v) * width + x + u;
        if (delta[index] < threshold) continue;
        const distance = Math.max(Math.abs(u), Math.abs(v));
        if (distance <= 3) core.push(index);
        else if (distance <= 7) {
          halo.push(index);
          if (distance <= 6) near++;
        } else surround++;
        if (distance === radius) boundary = true;
      }
    }
    if (core.length < 3) continue;
    if (near > core.length * 0.5) {
      // A defocused LED can have a wider core. Require a quiet outer
      // boundary and a sparse surround before accepting that footprint.
      if (radius < 10 || boundary || surround > (core.length + halo.length) * 0.25) continue;
      core.push(...halo);
    }

    const levels = rasters.map(pixels => core.reduce((sum, i) => sum + pixels[i], 0) / core.length)
      .sort((a, b) => a - b);
    // Require two distinct flashes and at least one dark frame. A single
    // corrupted frame or brief broad exposure change cannot qualify.
    if (levels.at(-2)! - levels[0] < threshold ||
        levels.at(-2)! - levels[0] < 0.7 * (levels.at(-1)! - levels[0])) continue;
    const peak = Math.max(...rasters.map(pixels => Math.max(...core.map(i => pixels[i]))));
    // Saturation in the locator still gives a bearing. The measurement cameras check their own peaks.
    spots.push({ x: spot.x, y: spot.y, peak });
  }
  if (spots.length > 1)
    throw new WideMiss("Several flashing spots are visible in the wide image", "multiple", spots.map(({ x, y }) => ({ x, y })), detail);
  if (!spots.length)
    throw new WideMiss(`Wide camera could not isolate the PWM LED (${detail}). Check LED brightness and ambient light.`, "none", [], detail);
  return { ...spots[0], width, height };
}

/** Choose a frame interval that advances PWM phase by about 2/5 of a cycle. */
function samplingRate(hz: number, { min, max }: { min: number; max: number }) {
  const target = Math.min(max, Math.max(min, 30));
  const cycle = Math.max(0, Math.round(hz / target - 0.4));
  return [hz / (cycle + 0.4), hz / (cycle + 1.4), hz / (cycle - 0.6)]
    .find(rate => rate > 0 && rate >= min && rate <= max);
}

export async function locateWideLed(lease: CameraLease, broker: PipeBroker, registry: RawPipeRegistry,
                                    settings: LiveSettings, signal: AbortSignal): Promise<WideLed & { raster: DynamicsRaster; max: number }> {
  const { camera } = lease;
  signal.throwIfAborted();
  const spec = rawPipeSpec(camera, undefined, 10);
  if (!pixelFormatSpec(camera.pixel_format) || spec.channels !== 1 || (spec.dtype !== "U8" && spec.dtype !== "U16"))
    throw new Error("Wide LED alignment requires a monochrome or Bayer camera format");
  const reader = createRequire(import.meta.url)(readerAddonPath()) as VisionShmReader;
  if (camera.getFeature("TriggerMode") !== "Off")
    throw new Error("Release the wide camera's trigger before LED alignment");
  const old = snapshotTiming(camera);
  const gain = camera.gain_available ? camera.gain : undefined;
  const auto = camera.gain_auto_available ? camera.gain_auto : undefined;
  recordCameraSettings(camera.serial, { ...old, trigger_activation: null, trigger_overlap: null, gain, gain_auto: auto });
  const cleanup: Array<() => void> = [];
  let problem: unknown;
  try {
    const pulseUs = 500_000 / settings.hz;
    await lease.reconfigure(() => {
      if (old.exposure_mode !== null && old.exposure_mode !== "Timed" && !camera.setExposureMode("Timed"))
        throw new Error("Wide camera refused timed exposure");
      if (camera.exposure_auto !== "Off") camera.exposure_auto = "Off";
      if (auto !== undefined && auto !== "Off") camera.gain_auto = "Off";
      // The wide image devotes fewer pixels to the LED than the foveas and
      // uses a short integration to discriminate flashes from static highlights.
      if (gain !== undefined && Math.max(12, settings.gainDb) > gain)
        camera.gain = Math.min(camera.gain_range.max, Math.max(12, settings.gainDb));
      camera.exposure = pulseUs;
      if (exposureMismatch(camera.exposure, pulseUs)) throw new Error("Wide camera refused a half-period LED exposure");
      const fps = samplingRate(settings.hz, camera.frame_rate_range);
      if (fps !== undefined) {
        if (!camera.frame_rate_enable) camera.frame_rate_enable = true;
        camera.frame_rate = fps;
      }
      if (camera.exposure_auto !== "Off" || (auto !== undefined && camera.gain_auto !== "Off"))
        throw new Error("Wide camera refused fixed exposure or gain");
    });
    const raw = registry.acquire({ kind: "raw", camera, pipeId: spec.id, spec });
    cleanup.push(raw.release);
    const pipe = broker.connect(spec.id);
    cleanup.push(() => { broker.disconnect(spec.id); });
    const handle = reader.open(pipe.shmName);
    cleanup.push(() => reader.close(handle));
    const { width, height } = spec;
    const n = width * height;
    const max = 2 ** spec.significantBits - 1;
    const bytes = spec.dtype === "U8" ? new Uint8Array(n) : undefined;
    const periodMs = 1_000 / Math.max(1, camera.frame_rate);
    // Discard in-flight frames at the old exposure before fencing the ring.
    await sleep(Math.max(2 * periodMs, old.exposure / 1000) + 50, undefined, { signal });
    let next = reader.latestSeq(handle) + 1n;
    const deadline = performance.now() + Math.max(1000, 8 * periodMs);
    const frames: DynamicsRaster[] = [];
    const stamps: bigint[] = [];
    while (frames.length < frameCount) {
      signal.throwIfAborted();
      const pixels = new Uint16Array(n);
      let frame = reader.readSeqInto(handle, bytes ?? pixels, next);
      while (!frame || "notYet" in frame) {
        if (performance.now() >= deadline) throw new Error("Timed out waiting for fresh wide camera frames");
        await sleep(5, undefined, { signal });
        frame = reader.readSeqInto(handle, bytes ?? pixels, next);
      }
      if ("closed" in frame) throw new Error("Wide camera disconnected during LED alignment");
      if ("gone" in frame) throw new Error("Wide camera frames were recycled during LED alignment");
      if (frame.width !== width || frame.height !== height)
        throw new Error("Wide camera geometry changed during LED alignment");
      if (bytes) pixels.set(bytes);
      const stamp = frame.meta.deviceTimestamp;
      if (stamp && stamp !== frame.meta.systemTimestamp) stamps.push(stamp);
      frames.push({ width, height, max, pixels });
      next++;
    }
    try {
      const raster = frames[frames.length - 1];
      try { return { ...findWideLed(frames), raster, max }; }
      catch (error) { throw Object.assign(error as Error, { raster, max }); }
    } catch (error) {
      const fps = camera.frame_rate.toFixed(3);
      const gainDb = camera.gain_available ? ` · ${camera.gain.toFixed(1)} dB` : "";
      let sampledPhase = "";
      if (stamps.length === frames.length && stamps.every((stamp, i) => !i || stamp > stamps[i - 1])) {
        const phases = stamps.map(stamp => (Number(stamp - stamps[0]) * settings.hz / 1e9) % 1).sort((a, b) => a - b);
        const largestGap = Math.max(...phases.map((p, i) => (phases[i + 1] ?? phases[0] + 1) - p));
        sampledPhase = ` · ${Math.round(100 * (1 - largestGap))}% phase coverage`;
      }
      if (error instanceof WideMiss) {
        error.detail += ` · ${fps} fps${gainDb}${sampledPhase}`;
        throw error;
      }
      const { raster, max: seenMax } = error as { raster?: DynamicsRaster; max?: number };
      throw Object.assign(new Error(`${error instanceof Error ? error.message : String(error)} (${fps} fps${gainDb}${sampledPhase})`),
        { raster, max: seenMax });
    }
  } catch (error) {
    problem = error;
    throw error;
  } finally {
    const failures: unknown[] = [];
    for (const close of cleanup.reverse()) {
      try { close(); } catch (error) { failures.push(error); }
    }
    try {
      await lease.reconfigure(() => {
        const failed = restoreTiming(camera, { ...old,
          exposure_mode: old.exposure_mode === "Timed" ? null : old.exposure_mode,
          trigger_activation: null, trigger_overlap: null,
        });
        if (gain !== undefined) {
          try { if (camera.gain !== gain) camera.gain = gain; }
          catch (error) { failed.push(String(error)); }
        }
        if (auto !== undefined) {
          try { if (camera.gain_auto !== auto) camera.gain_auto = auto; }
          catch (error) { failed.push(String(error)); }
        }
        if (camera.frame_rate_enable !== old.frame_rate_enable || camera.exposure_auto !== old.exposure_auto ||
            (old.exposure_mode !== null && camera.getExposureMode() !== old.exposure_mode) ||
            (old.exposure_auto === "Off" && exposureMismatch(camera.exposure, old.exposure)))
          failed.push("Camera timing readback differs from the original");
        if (auto !== undefined && camera.gain_auto !== auto) failed.push("Camera gain mode was not restored");
        if (gain !== undefined && (auto === undefined || auto === "Off") && !(Math.abs(camera.gain - gain) <= 0.1))
          failed.push("Camera gain readback differs from the original");
        if (failed.length) throw new Error(failed.join(", "));
      });
      cameraSettingsRestored(camera.serial, ["exposure_mode", "trigger_activation", "trigger_overlap",
        "frame_rate_enable", "frame_rate", "exposure", "exposure_auto", "gain", "gain_auto"]);
    } catch (error) { failures.push(error); }
    if (failures.length)
      throw new AggregateError(problem ? [problem, ...failures] : failures, "Could not restore wide camera after LED alignment");
  }
}

const checkPose = checkEnvelope;

export function alignmentPose(triple: CalibratedTriple, widePixel: Point2d, distanceMm: number | null,
                              envelopeV: number, scanAmplitudeV: number): VoltagePair {
  if (distanceMm !== null && !(Number.isFinite(distanceMm) && distanceMm > 0))
    throw new Error("Enter a positive distance to the LED");
  const angle = triple.conv.P2A.C(widePixel, true);
  const aim = inverseTriangulate(angle, resolveBaseline(triple.baselineMm), distanceMm ?? Infinity);
  return checkPoseWithin({ left: triple.conv.A2V.L(aim.l), right: triple.conv.A2V.R(aim.r) }, envelopeV, scanAmplitudeV);
}

export function refineAlignment(triple: CalibratedTriple, eye: LiveEye, heldVolts: Point2d,
                                spot: Point2d, envelopeV: number, scanAmplitudeV: number): Point2d {
  const zoom = triple.zoomOverride ?? triple.magnification?.[eye] ?? 1;
  const focal = triple.undistort?.focal;
  if (!focal) throw new Error("Wide camera calibration is required for LED alignment");
  const camera = triple.leases[eye].camera;
  const center = { x: camera.getFeatureInt("Width") / 2, y: camera.getFeatureInt("Height") / 2 };
  const from = triple.conv.V2A[eye](heldVolts);
  const h = triple.conv.A2H[eye](from);
  const project = ({ x, y }: Point2d): Point2d => {
    const w = h[6] * x + h[7] * y + h[8];
    if (Math.abs(w) < 1e-9) throw new Error(eye + " LED is outside the calibrated fovea view");
    return { x: (h[0] * x + h[1] * y + h[2]) / w, y: (h[3] * x + h[4] * y + h[5]) / w };
  };
  const actual = project(spot), neutral = project(center);
  const dx = (actual.x - neutral.x) / (focal.x * zoom), dy = (actual.y - neutral.y) / (focal.y * zoom);
  const aim = { x: Math.atan(Math.tan(from.x) + dx), y: Math.atan(Math.tan(from.y) + dy) };
  // Add only the calibrated differential so disagreement between the two
  // fitted maps cannot move a mirror whose measured spot is already centered.
  const base = triple.conv.A2V[eye](from), next = triple.conv.A2V[eye](aim);
  return checkPose(eye, { x: heldVolts.x + next.x - base.x, y: heldVolts.y + next.y - base.y },
    envelopeV, scanAmplitudeV);
}
