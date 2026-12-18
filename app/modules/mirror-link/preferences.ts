// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
import { DEFAULT_CHECKER_CAPTURE, DEFAULT_EYE_DISPLAY_PROFILE, DEFAULT_SCAN_PROFILE, MAX_CHECKER_SAMPLES, type CheckerCaptureOptions, type EyeDisplayProfile, type ScanGains, type ScanMode, type ScanProfile } from "./contract";
import { isScanMode, SCAN_MODES, normalizeScanProfile, SCAN_PROFILE_KEYS, normalizeExposureDelayUs } from "./scan";
import { clampAutoVergenceTimeout } from "./vergence-timeout";
import type { LinearDecoderAlgorithm } from "@lib/chip-grid";
import { readFourierScan } from "./periodic";

export const ZIGZAG_AMPLITUDE_KEYS = ["zigzag_amp_x", "zigzag_amp_y"] as const;
export type ZigzagAmplitudeManual = Record<"L" | "R", Record<typeof ZIGZAG_AMPLITUDE_KEYS[number], boolean>>;

export const MIRROR_LINK_PREFERENCES = ["mirror-link"];
export type MirrorLinkPreferences = Partial<ScanProfile> & {
  scan_synced?: boolean;
  display_synced?: boolean;
  display_profiles?: { L: EyeDisplayProfile; R: EyeDisplayProfile };
  rectify?: boolean;
  scan_profiles?: { L: ScanProfile; R: ScanProfile };
  scan_mode?: ScanMode;
  scan_exposure_delay_us?: number;
  scan_invert?: boolean;
  output_invert?: boolean;
  scan_amp?: number;
  /** Explicit provenance; absent legacy canonical profiles retain their values. */
  scan_amp_manual?: boolean;
  zigzag_amp_manual?: ZigzagAmplitudeManual;
  auto_vergence_timeout_s?: number;
  preview_gain?: number | null;
  scan_gains?: ScanGains;
  linear_algorithms?: Record<"L" | "R", LinearDecoderAlgorithm>;
  checker_capture?: Record<"L" | "R", CheckerCaptureOptions>;
  /** Legacy session-wide value, migrated to every context once. */
  gain?: number | null;
};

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

/** Discard malformed stored values and migrate the old shared gain. */
export function readPreferences(value: unknown): MirrorLinkPreferences {
  const doc =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const storedProfile = (value: unknown, fallback: ScanProfile): ScanProfile => {
    const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    return normalizeScanProfile({ ...raw, scan_mode: isScanMode(raw.scan_mode) ? raw.scan_mode : fallback.scan_mode, scan_fourier: raw.scan_fourier === undefined
      ? fallback.scan_fourier : readFourierScan(raw.scan_fourier) }, fallback);
  };
  const shared = storedProfile(doc, DEFAULT_SCAN_PROFILE);
  const profiles = doc.scan_profiles as Partial<Record<"L" | "R", unknown>> | undefined;
  const out: MirrorLinkPreferences = {
    scan_synced: typeof doc.scan_synced === "boolean" ? doc.scan_synced : true,
    scan_profiles: {
      L: storedProfile(profiles?.L, shared),
      R: storedProfile(profiles?.R, shared),
    },
  };
  for (const key of SCAN_PROFILE_KEYS) {
    const value = doc[key];
    const valid = key === "scan_fourier" ? value === null || readFourierScan(value) !== null
      : key === "scan_mode" ? isScanMode(value)
      : key === "saw_control_delay_us" || key === "snake_control_delay_us" ? value === null || validGain(value)
      : Array.isArray(DEFAULT_SCAN_PROFILE[key]) ? Array.isArray(value) && value.length === 2
      : typeof DEFAULT_SCAN_PROFILE[key] === "number" ? validGain(value)
      : typeof value === "boolean";
    if (valid) (out as Record<string, unknown>)[key] = shared[key];
  }
  // Legacy documents can store Snake settings only at the top level.
  // Return the entire migrated timing group so the scalar settings agree
  // with both normalized eye profiles when there are no stored eye profiles.
  if (validGain(doc.zigzag_period_us) || validGain(doc.zigzag_blank_us)) {
    out.zigzag_period_us = shared.zigzag_period_us;
    out.zigzag_row_duration_us = shared.zigzag_row_duration_us;
    out.zigzag_row_blank_us = shared.zigzag_row_blank_us;
    out.zigzag_flyback_blank_us = shared.zigzag_flyback_blank_us;
  }
  const manual = doc.zigzag_amp_manual as Partial<Record<"L" | "R", Partial<ZigzagAmplitudeManual["L"]>>> | undefined;
  const amplitudeFlags = (side: "L" | "R") => {
    const profile = profiles?.[side] as Partial<ScanProfile> | undefined;
    return {
      zigzag_amp_x: manual?.[side]?.zigzag_amp_x === true ||
        (manual?.[side]?.zigzag_amp_x !== false && validGain(profile?.zigzag_amp_x ?? doc.zigzag_amp_x)),
      zigzag_amp_y: manual?.[side]?.zigzag_amp_y === true ||
        (manual?.[side]?.zigzag_amp_y !== false && validGain(profile?.zigzag_amp_y ?? doc.zigzag_amp_y)),
    };
  };
  out.zigzag_amp_manual = { L: amplitudeFlags("L"), R: amplitudeFlags("R") };
  if ("auto_vergence_timeout_s" in doc)
    out.auto_vergence_timeout_s = clampAutoVergenceTimeout(
      doc.auto_vergence_timeout_s,
    );
  if (validGain(doc.scan_exposure_delay_us))
    out.scan_exposure_delay_us = normalizeExposureDelayUs(doc.scan_exposure_delay_us);
  if (isScanMode(doc.scan_mode)) out.scan_mode = doc.scan_mode;
  if (typeof doc.scan_invert === "boolean") out.scan_invert = doc.scan_invert;
  if (typeof doc.output_invert === "boolean") out.output_invert = doc.output_invert;
  if (!(validGain(doc.scan_amp) && doc.scan_amp >= 0 && doc.scan_amp <= 180))
    delete out.scan_amp;
  if (typeof doc.scan_amp_manual === "boolean") out.scan_amp_manual = doc.scan_amp_manual;
  const legacy = validGain(doc.gain) ? doc.gain : null;
  out.preview_gain = validGain(doc.preview_gain) ? doc.preview_gain : legacy;
  const gains = doc.scan_gains as Partial<ScanGains> | undefined;
  out.scan_gains = Object.fromEntries(
    SCAN_MODES.map((mode) => [
      mode,
      validGain(gains?.[mode]) ? gains![mode] : legacy,
    ]),
  ) as ScanGains;
  const sharedDisplay = normalizeDisplayProfile({
    preview_gain: out.preview_gain,
    scan_gains: out.scan_gains,
    output_invert: out.output_invert,
    rectify: doc.rectify,
  }, DEFAULT_EYE_DISPLAY_PROFILE);
  const displayProfiles = doc.display_profiles as Partial<Record<"L" | "R", unknown>> | undefined;
  const left = normalizeDisplayProfile(displayProfiles?.L, sharedDisplay);
  out.display_synced = typeof doc.display_synced === "boolean" ? doc.display_synced : true;
  out.display_profiles = {
    L: left,
    R: out.display_synced ? structuredClone(left) : normalizeDisplayProfile(displayProfiles?.R, sharedDisplay),
  };
  if (doc.linear_algorithms && typeof doc.linear_algorithms === "object") {
    const choices = doc.linear_algorithms as Partial<Record<"L" | "R", unknown>>;
    out.linear_algorithms = {
      L: choices.L === "original" ? "original" : "adaptive",
      R: choices.R === "original" ? "original" : "adaptive",
    };
  }
  if (doc.checker_capture && typeof doc.checker_capture === "object") {
    const options = doc.checker_capture as Partial<Record<"L" | "R", Partial<CheckerCaptureOptions>>>;
    const checked = (side: "L" | "R"): CheckerCaptureOptions => {
      const raw = options[side];
      return {
        armed: typeof raw?.armed === "boolean" ? raw.armed : DEFAULT_CHECKER_CAPTURE.armed,
        count: raw?.count !== undefined && Number.isInteger(raw.count) &&
          raw.count >= 1 && raw.count <= MAX_CHECKER_SAMPLES ? raw.count : DEFAULT_CHECKER_CAPTURE.count,
      };
    };
    out.checker_capture = { L: checked("L"), R: checked("R") };
  }
  return out;
}
