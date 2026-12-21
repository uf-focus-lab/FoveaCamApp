// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
import { DEFAULT_CHECKER_CAPTURE, MAX_CHECKER_SAMPLES, type CheckerCaptureOptions, type EyeDisplayProfile, type ScanGains, type ScanProfile } from "./contract";
import { isScanMode, SCAN_MODES, normalizeScanProfile } from "./scan";
import type { LinearDecoderAlgorithm } from "@lib/chip-grid";

export const ZIGZAG_AMPLITUDE_KEYS = ["zigzag_amp_x", "zigzag_amp_y"] as const;
export type ZigzagAmplitudeManual = Record<"L" | "R", Record<typeof ZIGZAG_AMPLITUDE_KEYS[number], boolean>>;

export const MIRROR_LINK_PREFERENCES = ["mirror-link"];

export const validGain = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

export function normalizeDisplayProfile(value: unknown, fallback: EyeDisplayProfile): EyeDisplayProfile {
  const raw = value as Partial<EyeDisplayProfile> | null | undefined;
  const gain = (input: unknown, initial: number | null) =>
    input === null || validGain(input) ? input : initial;
  return {
    preview_gain: gain(raw?.preview_gain, fallback.preview_gain),
    scan_gains: Object.fromEntries(SCAN_MODES.map(mode =>
      [mode, gain(raw?.scan_gains?.[mode], fallback.scan_gains[mode])],
    )) as ScanGains,
    output_invert: typeof raw?.output_invert === "boolean" ? raw.output_invert : fallback.output_invert,
    rectify: typeof raw?.rectify === "boolean" ? raw.rectify : fallback.rectify,
  };
}

type Eyes<T> = Record<"L" | "R", T>;
const eyes = (value: unknown) => (value && typeof value === "object" ? value : {}) as Partial<Eyes<unknown>>;
const bool = (value: unknown, fallback: boolean) => typeof value === "boolean" ? value : fallback;

export function readScanProfiles(stored: unknown, current: Eyes<ScanProfile>): Eyes<ScanProfile> {
  const read = (value: unknown, fallback: ScanProfile) => {
    const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    return normalizeScanProfile({ ...raw, scan_mode: isScanMode(raw.scan_mode) ? raw.scan_mode : fallback.scan_mode }, fallback);
  };
  const saved = eyes(stored);
  return { L: read(saved.L, current.L), R: read(saved.R, current.R) };
}

export function readDisplayProfiles(stored: unknown, current: Eyes<EyeDisplayProfile>, synced: boolean): Eyes<EyeDisplayProfile> {
  const saved = eyes(stored);
  const L = normalizeDisplayProfile(saved.L, current.L);
  return { L, R: synced ? structuredClone(L) : normalizeDisplayProfile(saved.R, current.R) };
}

export function readZigzagManual(stored: unknown, current: ZigzagAmplitudeManual): ZigzagAmplitudeManual {
  const saved = eyes(stored) as Partial<Eyes<Partial<ZigzagAmplitudeManual["L"]>>>;
  const read = (side: "L" | "R") => ({
    zigzag_amp_x: bool(saved[side]?.zigzag_amp_x, current[side].zigzag_amp_x),
    zigzag_amp_y: bool(saved[side]?.zigzag_amp_y, current[side].zigzag_amp_y),
  });
  return { L: read("L"), R: read("R") };
}

export function readAlgorithms(stored: unknown): Eyes<LinearDecoderAlgorithm> {
  const saved = eyes(stored);
  return { L: saved.L === "original" ? "original" : "adaptive", R: saved.R === "original" ? "original" : "adaptive" };
}

export function readCheckerCapture(stored: unknown): Eyes<CheckerCaptureOptions> {
  const saved = eyes(stored) as Partial<Eyes<Partial<CheckerCaptureOptions>>>;
  const read = (side: "L" | "R"): CheckerCaptureOptions => {
    const raw = saved[side];
    return {
      armed: bool(raw?.armed, DEFAULT_CHECKER_CAPTURE.armed),
      count: raw?.count !== undefined && Number.isInteger(raw.count) &&
        raw.count >= 1 && raw.count <= MAX_CHECKER_SAMPLES ? raw.count : DEFAULT_CHECKER_CAPTURE.count,
    };
  };
  return { L: read("L"), R: read("R") };
}

export const readBool = (stored: unknown, current: boolean) => bool(stored, current);
