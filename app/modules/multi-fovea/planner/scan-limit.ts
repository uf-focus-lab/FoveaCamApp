// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";
import { scanAngles, sweepUs } from "@modules/mirror-link/scan";
import { verticalScanFov } from "@modules/mirror-link/amplitude";
import { DEFAULT_MULTI_FOVEA_SCAN_HZ } from "../contract";
import type { VisitRig } from "./loop";
import { clipToField, reach, type RollingField } from "./field";
import { ROLLING_LIMITS, type RollingScanDefaults } from "./defaults";
import type { Eye } from "./rig";
import { visitOffset, type VisitScan } from "./scan";
import type { TargetDefinition } from "./targets";

export type ScanLimitRequest = Pick<TargetDefinition, "eyes" | "distanceMm"> & {
  center: Point2d;
  profile: Pick<VisitScan, "scan_mode" | "scan_hz" | "scan_axis_deg" | "scan_ratio" | "scan_invert">;
};

const scanSlewFraction = 0.9;

export function rollingScanDefaults(field: RollingField, motion: VisitRig["motion"],
                                    verticalFov?: Record<Eye, number | null>): RollingScanDefaults {
  function optics(eye: Eye) {
    const fov = verticalFov ? verticalFov[eye] : verticalScanFov(field.focal.y, field.footprint[eye].height);
    const convert = motion.A2V[eye];
    const radii = field.radii[eye];
    const h = 1e-5;
    const clipped = (angle: Point2d) => convert(clipToField(field, eye, angle));
    function gainAt(r: number, theta: number, map = convert) {
      const x = r * Math.cos(theta), y = r * Math.sin(theta);
      const v = map({ x, y }), dx = map({ x: x + h, y }), dy = map({ x, y: y + h });
      return Math.max(Math.hypot(dx.x - v.x, dy.x - v.x), Math.hypot(dx.y - v.y, dy.y - v.y)) / h;
    }
    let gain = gainAt(0, 0);
    let edgeGain = gain;
    // Radial clipping can increase tangential speed along the boundary.
    for (let i = 0; i < radii.length; i++) {
      const theta = (i + 0.5) * 2 * Math.PI / radii.length;
      const r = reach(field, eye, theta);
      gain = Math.max(gain, gainAt(r / 2, theta), gainAt(r, theta));
      edgeGain = Math.max(edgeGain, gainAt(r + 4 * h, theta, clipped));
    }
    return { fov, gain, edgeGain: Math.max(gain, edgeGain) };
  }
  function defaults({ fov, gain, edgeGain }: ReturnType<typeof optics>) {
    const { maxAmplitude } = ROLLING_LIMITS;
    const amplitude = fov ? Math.atan(0.8 * Math.tan(fov / 2)) * 180 / Math.PI : 0.1;
    const opticalAmplitude = Math.min(maxAmplitude, Math.max(0.01, Math.round(amplitude * 100) / 100));
    const scan_hz = DEFAULT_MULTI_FOVEA_SCAN_HZ;
    const reservedSlew = scanSlewFraction * motion.maxSlewVoltsPerMs * 1000;
    function profile(pathRadiansPerDegree: number) {
      // Cap the saved slew budget at the product of the highest supported rate and optical amplitude.
      const maxAmplitudeHz = opticalAmplitude * ROLLING_LIMITS.maxHz;
      const slewAmplitudeHz = Math.min(maxAmplitudeHz, reservedSlew / (gain * pathRadiansPerDegree));
      const clippedSlewAmplitudeHz = Math.min(maxAmplitudeHz, reservedSlew / (edgeGain * pathRadiansPerDegree));
      const scan_amp = Math.max(0.01, Math.min(opticalAmplitude, Math.floor(slewAmplitudeHz * 100 / scan_hz) / 100));
      return { scan_amp, scan_hz, opticalAmplitude, slewAmplitudeHz, clippedSlewAmplitudeHz };
    }
    return { ring: profile(2 * Math.PI * Math.PI / 180), strip: profile(2 * Math.PI / 180) };
  }
  const L = optics("L"), R = optics("R");
  return { L: defaults(L), R: defaults(R),
    stereo: defaults({ fov: L.fov && R.fov ? Math.min(L.fov, R.fov) : null,
      gain: Math.max(L.gain, R.gain), edgeGain: Math.max(L.edgeGain, R.edgeGain) }) };
}

export type ScanAmplitudeRange = {
  limit: number;
  fiveFov?: Pick<VisitScan, "scan_amp" | "scan_hz">;
};

function verticalDegrees(field: RollingField | undefined, eyes: TargetDefinition["eyes"]) {
  if (!field) return 0;
  const fov = (eye: Eye) => field.foveaFov?.[eye]?.y ??
    (field.foveaFov ? 0 : verticalScanFov(field.focal.y, field.footprint[eye].height) ?? 0);
  return (eyes === "stereo" ? Math.min(fov("L"), fov("R")) : fov(eyes)) * 180 / Math.PI;
}

export function amplitudeCeiling(field: RollingField | undefined, eyes: TargetDefinition["eyes"]) {
  return Math.min(180, Math.max(ROLLING_LIMITS.maxAmplitude, Math.ceil(5 * verticalDegrees(field, eyes))));
}

// A stationary scan bounds the editor range. The compiler still checks the actual
// predicted motion, including the incoming velocity and the fallback stop.
export function scanAmplitudeLimit({ center, eyes, distanceMm, profile }: ScanLimitRequest, motion: VisitRig["motion"],
                                   field?: RollingField): ScanAmplitudeRange {
  const { A2V, baselineMm, shiftRad, maxSlewVoltsPerMs, voltageLimit } = motion;
  const ring = profile.scan_mode === "ellipse";
  const steps = ring ? 128 : 32;
  const scan: VisitScan = { ...profile, scan_amp: 1, scan_phase: 0, scan_window: [0, 1] };
  const offsets = Array.from({ length: steps + 1 }, (_, i) => visitOffset(scan, i / steps));
  // Leave headroom for launch and braking, which can reach a steeper part
  // of the calibrated voltage curve than the exposed sweep.
  const slewPerStep = scanSlewFraction * maxSlewVoltsPerMs / (1000 * steps);
  const delta = (v: Point2d, prev?: Point2d) => {
    if (!(Math.max(Math.abs(v.x), Math.abs(v.y)) <= voltageLimit)) return Infinity;
    return prev ? Math.max(Math.abs(v.x - prev.x), Math.abs(v.y - prev.y)) : 0;
  };
  function requiredPeriodUs(amp: number, stopAt = Infinity) {
    let left: Point2d | undefined, right: Point2d | undefined;
    let peak = 0;
    for (const offset of offsets) {
      const pair = scanAngles(center, { x: offset.x * amp, y: offset.y * amp }, baselineMm, distanceMm ?? Infinity, shiftRad);
      if (eyes !== "R") {
        const v = A2V.L(field ? clipToField(field, "L", pair.l) : pair.l);
        peak = Math.max(peak, delta(v, left));
        left = v;
      }
      if (eyes !== "L") {
        const v = A2V.R(field ? clipToField(field, "R", pair.r) : pair.r);
        peak = Math.max(peak, delta(v, right));
        right = v;
      }
      if (peak > stopAt * slewPerStep) break;
    }
    return Math.ceil(peak / slewPerStep);
  }
  const period = sweepUs(profile.scan_hz);
  let lo = 0, hi = amplitudeCeiling(field, eyes) * 100;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (requiredPeriodUs(mid / 100, period) <= period) lo = mid;
    else hi = mid - 1;
  }
  const limit = lo / 100;
  const fullSweep = 5 * verticalDegrees(field, eyes);
  const scan_amp = Math.ceil(fullSweep / 2 * 100) / 100;
  if (!scan_amp || scan_amp > 180) return { limit };
  const scan_hz = scan_amp <= limit ? profile.scan_hz : Math.min(profile.scan_hz, Math.floor(1e6 / requiredPeriodUs(scan_amp)));
  return scan_hz < ROLLING_LIMITS.minHz ? { limit } : { limit, fiveFov: { scan_amp, scan_hz } };
}
