// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { SCAN_HZ_RANGE, sweepUs } from "@modules/mirror-link/scan";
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

