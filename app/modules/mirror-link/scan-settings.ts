// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The scan and display settings of both eyes: linking, limits, defaults from the field of
// view, and what is saved. They outlive a visit and listen for good, so an edit counts at once,
// also while the app opens or is closed: neither the saved values nor the defaults undo it.
// spec: docs/spec/application/mirror-link.md#parts

import type { LinearDecoderAlgorithm } from "@lib/chip-grid";
import { EYES, type Eye } from "@lib/eyes";
import { errorLine } from "@lib/util/errors";
import { report } from "@orchestrator/diagnostics";
import { persistKeys, same, stateKeys } from "@orchestrator/persist-keys";
import type { Author, ServerSession } from "@orchestrator/runtime";
import { read, update } from "@orchestrator/store-hub";
import { defaultScanAmplitude, defaultZigzagAmplitude, maximumScanAmplitude } from "./amplitude";
import { DEFAULT_SCAN_PROFILE, mirrorLink, type EyeDisplayPatch, type EyeDisplayProfile, type ScanMode, type ScanProfile } from "./contract";
import {
  MIRROR_LINK_PREFERENCES,
  normalizeDisplayProfile,
  readAlgorithms,
  readBool,
  readCheckerCapture,
  readDisplayProfiles,
  readScanProfiles,
  readZigzagManual,
  ZIGZAG_AMPLITUDE_KEYS,
  type ZigzagAmplitudeManual,
} from "./preferences";
import { normalizeScanProfile, SCAN_AMP_RANGE, splitScanProfiles } from "./scan";
import { clampScanProfileHz, scanMaxHz } from "./scan-controls";
import { eyeScanPlan, type EyeScanPlan } from "./scan-program";
import { clampAutoVergenceTimeout } from "./vergence-timeout";

/** Whose settings linked eyes share after a write: the eye it changed, the left when both or none. */
const changedEye = (next: Record<Eye, object>, before: Record<Eye, object>): Eye =>
  same(next.L, before.L) && !same(next.R, before.R) ? "R" : "L";

export interface DisplayChange { rectifyChanged: boolean; gainsChanged: boolean }

/** What a visit does with an edit. */
export interface SettingsVisit {
  /** Draws and flies the profiles as they are now. */
  moved(): void;
  /** Brings the views and the cameras to the displays. */
  shown(change: DisplayChange): void;
}
const NO_VISIT: SettingsVisit = { moved() {}, shown() {} };

export function createScanSettings(s: ServerSession<typeof mirrorLink>) {
  let visit = NO_VISIT;
  let scanMaxRates: Record<Eye, number | null> | null = null;

  /** A visit begins; no camera is armed yet. Answers what lets it go. */
  function enter(entered: SettingsVisit): () => void {
    visit = entered;
    scanMaxRates = null;
    return () => {
      if (visit !== entered) return;
      visit = NO_VISIT;
      scanMaxRates = null;
    };
  }

  /** The scan rate the armed camera of `side` can take. */
  function limitRate(side: Eye, maxHz: number | null): void {
    scanMaxRates = { ...(scanMaxRates ?? { L: null, R: null }), [side]: maxHz };
    s.telemetry({ scan_max_hz: scanMaxRates });
  }

  /** The profiles last taken: a direct write is in the state before it is seen here. */
  let profiles = s.state.scan_profiles;

  function profileOf(side: Eye): ScanProfile {
    return normalizeScanProfile(s.state.scan_profiles[side], profiles[side]);
  }

  const normalized = (from: Record<Eye, ScanProfile>) =>
    ({ L: normalizeScanProfile(from?.L, profiles.L), R: normalizeScanProfile(from?.R, profiles.R) });

  function planFor(side: Eye): EyeScanPlan {
    return eyeScanPlan(profileOf(side));
  }

  let amplitudeManual = false;
  let zigzagAmplitudeManual: ZigzagAmplitudeManual = {
    L: { zigzag_amp_x: false, zigzag_amp_y: false },
    R: { zigzag_amp_x: false, zigzag_amp_y: false },
  };
  let linkedZigzagDefaults = mirrorLink.telemetry.scan_zigzag_amp_default;
  let eyeZigzagDefaults = mirrorLink.telemetry.scan_zigzag_amp_default_eyes;

  function withZigzagDefaults(profiles: Record<Eye, ScanProfile>, linked: boolean): Record<Eye, ScanProfile> {
    const next = { L: { ...profiles.L }, R: { ...profiles.R } };
    for (const side of EYES) {
      const defaults = linked ? linkedZigzagDefaults : eyeZigzagDefaults[side];
      for (const [axis, key] of ZIGZAG_AMPLITUDE_KEYS.entries())
        if (!zigzagAmplitudeManual[side][key]) next[side][key] = defaults[axis];
    }
    return next;
  }

  /** Sets a state key, telling its writer only when the value is not the one written. */
  function tell<K extends keyof typeof s.state>(key: K, value: (typeof s.state)[K], by?: Author): void {
    if (!same(value, s.state[key])) s.setState(key, value, by);
  }

  function setScanProfiles(next: Record<Eye, ScanProfile>, by?: Author): void {
    tell("scan_profiles", next, by);
    profiles = s.state.scan_profiles;
  }

  /** Takes both eyes' profiles, within the rate the armed cameras can take. */
  function acceptScanProfiles(requested: Record<Eye, ScanProfile>, by?: Author): void {
    const rates = scanMaxRates;
    const limit = (side: Eye) => rates
      ? clampScanProfileHz(requested[side], scanMaxHz(rates, s.state.scan_synced, side))
      : requested[side];
    setScanProfiles({ L: limit("L"), R: limit("R") }, by);
  }

  /** What a write of `scan_profiles` asks for, and whose linked eyes share. An amplitude it changes is set by hand. */
  function readWritten(written: Record<Eye, ScanProfile>): { next: Record<Eye, ScanProfile>; eye: Eye } {
    const before = normalized(profiles), next = normalized(written);
    for (const side of EYES) {
      for (const key of ZIGZAG_AMPLITUDE_KEYS)
        if (next[side][key] !== before[side][key]) zigzagAmplitudeManual[side][key] = true;
      if (next[side].scan_amp !== before[side].scan_amp) amplitudeManual = true;
    }
    return { next, eye: changedEye(next, before) };
  }

  /** Takes a write of `scan_profiles`, the operator's or an accessory's. */
  function editScanProfiles(written: Record<Eye, ScanProfile>, by: Author): void {
    const { next, eye } = readWritten(written);
    if (s.state.scan_synced) {
      const manual = zigzagAmplitudeManual[eye];
      zigzagAmplitudeManual = { L: { ...manual }, R: { ...manual } };
      acceptScanProfiles(splitScanProfiles(next[eye]), by);
    } else acceptScanProfiles(next, by);
    saveScan();
    visit.moved();
  }

  function syncScanProfiles(linked: boolean, source: Eye, by: Author): void {
    if (linked) {
      zigzagAmplitudeManual = { L: { ...zigzagAmplitudeManual[source] }, R: { ...zigzagAmplitudeManual[source] } };
      acceptScanProfiles(withZigzagDefaults(splitScanProfiles(profileOf(source)), true), by);
    } else acceptScanProfiles(withZigzagDefaults(s.state.scan_profiles, false), by);
    saveScan();
    visit.moved();
  }

  function setScanLinked(linked: boolean, source: Eye, by: Author): void {
    if (linked === s.state.scan_synced) return;
    s.setState("scan_synced", linked, by);
    syncScanProfiles(linked, source, by);
  }

  const preferences = persistKeys(
    { read, update },
    MIRROR_LINK_PREFERENCES,
    {
      ...stateKeys(s, {
        scan_synced: readBool,
        auto_vergence_timeout_s: (stored) => clampAutoVergenceTimeout(stored),
        checker_capture: readCheckerCapture,
        display_synced: readBool,
      }),
      scan_profiles: {
        get: () => s.state.scan_profiles,
        set: setScanProfiles,
        normalize: readScanProfiles,
      },
      display_profiles: {
        get: () => s.state.display_profiles,
        set: setDisplayProfiles,
        normalize: (stored, current) => readDisplayProfiles(stored, current, s.state.display_synced),
      },
      scan_amp_manual: {
        get: () => amplitudeManual,
        set: (manual: boolean) => { amplitudeManual = manual; },
        normalize: readBool,
      },
      zigzag_amp_manual: {
        get: () => structuredClone(zigzagAmplitudeManual),
        set: (manual: ZigzagAmplitudeManual) => { zigzagAmplitudeManual = manual; },
        normalize: readZigzagManual,
      },
      linear_algorithms: {
        get: () => ({
          L: s.state.decoder_eyes.L.algorithm ?? "adaptive",
          R: s.state.decoder_eyes.R.algorithm ?? "adaptive",
        }),
        set: (algorithms: Record<Eye, LinearDecoderAlgorithm>) => {
          const { L, R } = s.state.decoder_eyes;
          s.setState("decoder_eyes", { L: { ...L, algorithm: algorithms.L }, R: { ...R, algorithm: algorithms.R } });
        },
        normalize: readAlgorithms,
      },
    },
    (e) => report("mirror-link", `preferences could not be saved: ${errorLine(e)}`, "warning"),
  );
  const saveScan = () => preferences.save("scan_synced", "scan_profiles", "scan_amp_manual", "zigzag_amp_manual");
  const saveDisplay = () => preferences.save("display_synced", "display_profiles");

  /** Brings the profiles within what the cameras armed since can take. A direct write not taken
   *  yet, as while another key of its patch is applied, is left to its own turn. */
  function takeLimits(): void {
    const now = s.state.scan_profiles;
    if (now !== profiles) return;
    acceptScanProfiles(now);
    if (s.state.scan_profiles !== now) saveScan();
  }

  function resetZigzagAmplitude(side: Eye, key: typeof ZIGZAG_AMPLITUDE_KEYS[number], by: Author): void {
    if (s.state.scan_synced) {
      zigzagAmplitudeManual.L[key] = false;
      zigzagAmplitudeManual.R[key] = false;
    } else zigzagAmplitudeManual[side][key] = false;
    acceptScanProfiles(withZigzagDefaults(s.state.scan_profiles, s.state.scan_synced), by);
    saveScan();
    visit.moved();
  }

  /** The amplitudes the foveas' field of view gives, where none was set by hand. */
  function takeDefaults(fov: { x: number; y: number }[]): void {
    const intrinsicAmplitudeMax = maximumScanAmplitude(fov[0].y, fov[1].y) ?? SCAN_AMP_RANGE.max;
    const defaultAmplitude = defaultScanAmplitude(fov[0].y, fov[1].y) ?? DEFAULT_SCAN_PROFILE.scan_amp;
    const now = s.state.scan_profiles;
    const amplitudes = amplitudeManual ? now
      : { L: { ...now.L, scan_amp: defaultAmplitude }, R: { ...now.R, scan_amp: defaultAmplitude } };
    const amplitudeMax = Math.max(SCAN_AMP_RANGE.max, intrinsicAmplitudeMax, defaultAmplitude, amplitudes.L.scan_amp, amplitudes.R.scan_amp);
    const angularDefaults = fov.map(({ x, y }) => [defaultZigzagAmplitude(x), defaultZigzagAmplitude(y)]);
    const fallback = [DEFAULT_SCAN_PROFILE.zigzag_amp_x, DEFAULT_SCAN_PROFILE.zigzag_amp_y] as const;
    const defaultForAxis = (axis: 0 | 1) => {
      const left = angularDefaults[0][axis];
      const right = angularDefaults[1][axis];
      return left === null || right === null ? left ?? right ?? fallback[axis] : Math.min(left, right);
    };
    linkedZigzagDefaults = [defaultForAxis(0), defaultForAxis(1)];
    eyeZigzagDefaults = {
      L: [angularDefaults[0][0] ?? linkedZigzagDefaults[0], angularDefaults[0][1] ?? linkedZigzagDefaults[1]],
      R: [angularDefaults[1][0] ?? linkedZigzagDefaults[0], angularDefaults[1][1] ?? linkedZigzagDefaults[1]],
    };
    const zigzagProfiles = withZigzagDefaults(amplitudes, s.state.scan_synced);
    acceptScanProfiles(zigzagProfiles);
    s.telemetry({
      scan_amp_default: defaultAmplitude,
      scan_zigzag_amp_default: linkedZigzagDefaults,
      scan_zigzag_amp_default_eyes: eyeZigzagDefaults,
      scan_zigzag_amp_max: [
        Math.min(180, Math.max(2, maximumScanAmplitude(fov[0].x, fov[1].x) ?? 0, zigzagProfiles.L.zigzag_amp_x, zigzagProfiles.R.zigzag_amp_x)),
        Math.min(180, Math.max(2, intrinsicAmplitudeMax, zigzagProfiles.L.zigzag_amp_y, zigzagProfiles.R.zigzag_amp_y)),
      ],
      scan_amp_max: amplitudeMax,
    });
  }

  /** The displays last taken: a direct write is in the state before it is seen here. */
  let display = s.state.display_profiles;
  function setDisplayProfiles(profiles: Record<Eye, EyeDisplayProfile>, by?: Author): void {
    tell("display_profiles", profiles, by);
    display = s.state.display_profiles;
  }

  /** Takes both eyes' displays; answers what changed for the cameras and views. */
  function takeDisplay(profiles: Record<Eye, EyeDisplayProfile>, by: Author): DisplayChange {
    const before = display;
    setDisplayProfiles(profiles, by);
    saveDisplay();
    return {
      rectifyChanged: EYES.some(eye => before[eye].rectify !== profiles[eye].rectify),
      gainsChanged: EYES.some(eye => before[eye].preview_gain !== profiles[eye].preview_gain ||
        Object.keys(before[eye].scan_gains).some(mode => before[eye].scan_gains[mode as ScanMode] !== profiles[eye].scan_gains[mode as ScanMode])),
    };
  }

  /** Sets one eye's display, or both linked. */
  function editDisplay(side: Eye, patch: EyeDisplayPatch, by: Author, linked = s.state.display_synced) {
    const now = s.state.display_profiles, profile = normalizeDisplayProfile(patch, now[side]);
    return takeDisplay(linked ? { L: profile, R: structuredClone(profile) } : { ...now, [side]: profile }, by);
  }

  /** Takes a direct write of `display_profiles`. */
  function editDisplays(profiles: Record<Eye, EyeDisplayProfile>, by: Author) {
    const read = (from: Record<Eye, EyeDisplayProfile>) => ({ L: normalizeDisplayProfile(from.L, display.L), R: normalizeDisplayProfile(from.R, display.R) });
    const next = read(profiles);
    if (!s.state.display_synced) return takeDisplay(next, by);
    const profile = next[changedEye(next, read(display))];
    return takeDisplay({ L: profile, R: structuredClone(profile) }, by);
  }

  const edits: Partial<Record<string, (by: Author) => void>> = {
    // The same patch may have written the profiles, whose own turn comes later.
    scan_synced: by => syncScanProfiles(s.state.scan_synced, readWritten(s.state.scan_profiles).eye, by),
    scan_profiles: by => editScanProfiles(s.state.scan_profiles, by),
    display_profiles: by => visit.shown(editDisplays(s.state.display_profiles, by)),
    // Linked eyes share one gain range, unlinked ones have their own.
    display_synced: by => visit.shown({ ...editDisplays(s.state.display_profiles, by), gainsChanged: true }),
    auto_vergence_timeout_s() {
      tell("auto_vergence_timeout_s", clampAutoVergenceTimeout(s.state.auto_vergence_timeout_s));
      preferences.save("auto_vergence_timeout_s");
    },
    decoder_eyes: () => preferences.save("linear_algorithms"),
  };
  s.onState((key, _value, by) => edits[key]?.(by));
  void preferences.load();

  return {
    enter, tell, preferences, takeLimits, takeDefaults, limitRate,
    planFor, editScanProfiles, setScanLinked, resetZigzagAmplitude,
    setDisplayProfiles, editDisplay, editDisplays, saveDisplay,
  };
}

export type ScanSettings = ReturnType<typeof createScanSettings>;
