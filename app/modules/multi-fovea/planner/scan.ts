// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { invertOffset, normalizeAxisDeg, patternOffset, SCAN_HZ_RANGE, sweepUs } from "@modules/mirror-link/scan";
import type { ScanWindow } from "@modules/mirror-link/contract";
import { DEFAULT_MULTI_FOVEA_SCAN_HZ, MAX_MULTI_FOVEA_SCAN_HZ } from "../contract";

export type VisitScan = {
  scan_mode: "ellipse" | "linear";
  scan_hz: number;
  scan_phase: number;
  scan_axis_deg: number;
  scan_amp: number;
  scan_ratio: number;
  scan_invert: boolean;
  scan_window: ScanWindow;
};

export const DEFAULT_VISIT_SCAN: VisitScan = {
  scan_mode: "ellipse", scan_hz: DEFAULT_MULTI_FOVEA_SCAN_HZ, scan_phase: 0, scan_axis_deg: 0, scan_amp: 0.5,
  scan_ratio: 1, scan_invert: false, scan_window: [0, 1],
};

export type ScanProgram = { kind: "ring" | "strip"; profile: VisitScan };

/** A ring exposes one whole turn; a strip exposes its window of one sweep. */
export function scheduledProfile(program: ScanProgram): VisitScan {
  return program.kind === "ring" ? { ...program.profile, scan_window: [0, 1] } : program.profile;
}

/** The exposed part of one sweep, in µs from the sweep start. */
export function scanWindowUs(p: VisitScan) {
  if (!(p.scan_hz >= SCAN_HZ_RANGE.min && p.scan_hz <= MAX_MULTI_FOVEA_SCAN_HZ) || !Number.isFinite(p.scan_phase))
    throw new Error("Invalid scan frequency or phase");
  const periodUs = sweepUs(p.scan_hz);
  const [a, b] = p.scan_window;
  if (!(a >= 0 && b > a && b <= 1)) throw new Error("Invalid exposure window");
  const fromUs = Math.round(a * periodUs);
  const pulseUs = Math.round(b * periodUs) - fromUs;
  if (pulseUs < 1) throw new Error("Exposure window is shorter than one microsecond");
  return { periodUs, fromUs, pulseUs };
}

export function validateScanProfile(p: VisitScan): void {
  scanWindowUs(p);
}

export function visitOffset(p: VisitScan, phase: number) {
  if (p.scan_mode === "ellipse") {
    return invertOffset(patternOffset("ellipse", phase, p.scan_axis_deg, p.scan_amp, p.scan_ratio), p.scan_invert);
  }
  const theta = p.scan_axis_deg * Math.PI / 180;
  const distance = (2 * phase - 1) * p.scan_amp * Math.PI / 180;
  return invertOffset({ x: -Math.sin(theta) * distance, y: Math.cos(theta) * distance }, p.scan_invert);
}


/** Bound the rotated bright strip and its normal sweep inside the optical sensor. */
export function framedStripAmplitude(profile: VisitScan, stripLengthRad: number,
                                     fov: { x: number; y: number }) {
  const amplitude = profile.scan_amp;
  const axis = Math.abs(normalizeAxisDeg(2 * profile.scan_axis_deg) / 2);
  // The standard automatic sweep already reserves a margin for a nearly level strip.
  const bucket = Math.round(axis / 5) * 5;
  if (profile.scan_mode !== "linear" || bucket <= 5) return amplitude;
  const normalFraction = Math.max(...profile.scan_window.map(phase => Math.abs(2 * phase - 1)));
  if (!normalFraction) return amplitude;
  const span = stripLengthRad / 2;
  // Bound a five-degree bucket rather than changing the command with every small fit fluctuation.
  const low = (bucket - 2.5) * Math.PI / 180;
  const high = Math.min(90, bucket + 2.5) * Math.PI / 180;
  // For each sensor dimension solve span*cos(theta) + sweep*sin(theta) <= aperture.
  // Include the stationary minimum of the bound when it falls inside this bucket.
  const bound = (aperture: number, from: number, through: number) => {
    const critical = Math.acos(Math.min(1, span / aperture));
    const t = Math.max(from, Math.min(through, critical));
    return (aperture - span * Math.cos(t)) / Math.max(1e-9, Math.sin(t));
  };
  // Leave room for the observed strip's center to drift during the exposure.
  const availableX = bound(.95 * fov.x / 2, low, high);
  const availableY = bound(.95 * fov.y / 2, Math.PI / 2 - high, Math.PI / 2 - low);
  const maximum = Math.min(availableX, availableY) * 180 / (Math.PI * normalFraction);
  const rounded = Math.floor(maximum * 100 + 1e-8) / 100;
  // A large reduction can remove the outer portion of the encoded sweep. If the
  // field cannot contain it with a modest trim, keep the chosen coverage.
  return rounded >= .8 * amplitude && rounded <= amplitude - .03 ? rounded : amplitude;
}
