// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The scan and display settings of both eyes: linking, limits, defaults from the field of
// view, and what is saved. They outlive a visit: an edit made between a failed opening and
// the next is still told from what the last one set.
// spec: docs/spec/application/mirror-link.md#parts

import type { LinearDecoderAlgorithm } from "@lib/chip-grid";
import { EYES, type Eye } from "@lib/eyes";
import { errorLine } from "@lib/util/errors";
import { report } from "@orchestrator/diagnostics";
import { persistKeys, same, stateKeys } from "@orchestrator/persist-keys";
import type { Author, ServerSession, SessionDefinition } from "@orchestrator/runtime";
import { read, update } from "@orchestrator/store-hub";
import { defaultScanAmplitude, defaultZigzagAmplitude, maximumScanAmplitude } from "./amplitude";
import { mirrorLink, type EyeDisplayPatch, type EyeDisplayProfile, type ScanMode, type ScanProfile } from "./contract";
import {
  MIRROR_LINK_PREFERENCES,
  normalizeDisplayProfile,
  readAlgorithms,
  readBool,
  readCheckerCapture,
  readDisplayProfiles,
  readScanProfiles,
  readZigzagManual,
  validGain,
  ZIGZAG_AMPLITUDE_KEYS,
  type ZigzagAmplitudeManual,
} from "./preferences";
import {
  clampWindow,
  isScanMode,
  normalizeAxisDeg,
  normalizeScanPhase,
  normalizeScanProfile,
  sameWindowValue,
  SCAN_AMP_RANGE,
  SCAN_PROFILE_KEYS,
  SCAN_RATIO_RANGE,
  scanProfileFromState,
  splitScanProfiles,
  WINDOW_MAX,
} from "./scan";
import { clampScanProfileHz, scanMaxHz } from "./scan-controls";
import { eyeScanPlan, type EyeScanPlan } from "./scan-program";
import { clampAutoVergenceTimeout } from "./vergence-timeout";

/** Whose settings linked eyes share after a write: the eye it changed, the left when both or none. */
const changedEye = (next: Record<Eye, object>, before: Record<Eye, object>): Eye =>
  same(next.L, before.L) && !same(next.R, before.R) ? "R" : "L";

/** A window from whatever a client wrote, clamped (spec §exposure-windows). */
const windowFrom = (v: unknown): [number, number] =>
  Array.isArray(v) && v.length === 2
    ? clampWindow([Number(v[0]), Number(v[1])])
    : [0, WINDOW_MAX];

export function createScanSettings(s: ServerSession<typeof mirrorLink>) {
  let publishScanGeometry = (): void => {};
  const scanMode = (): ScanMode =>
    isScanMode(s.state.scan_mode) ? s.state.scan_mode : "ellipse";

  let amplitudeMax: number = SCAN_AMP_RANGE.max;
  let scanMaxRates: Record<Eye, number | null> | null = null;

  /** A visit begins: `moved` draws and flies what its edits change. No camera is armed yet. */
  function enter(moved: () => void): void {
    publishScanGeometry = moved;
    scanMaxRates = null;
  }

  /** The scan rate the armed camera of `side` can take. */
  function limitRate(side: Eye, maxHz: number | null): void {
    scanMaxRates = { ...(scanMaxRates ?? { L: null, R: null }), [side]: maxHz };
    s.telemetry({ scan_max_hz: scanMaxRates });
  }

  function patternParams(): { axis: number; amp: number; ratio: number } {
    const amp = Number.isFinite(s.state.scan_amp) ? s.state.scan_amp : 0;
    const ratio = Number.isFinite(s.state.scan_ratio) ? s.state.scan_ratio : 1;
    return {
      axis: normalizeAxisDeg(s.state.scan_axis_deg),
      amp: Math.min(Math.max(amp, SCAN_AMP_RANGE.min), amplitudeMax),
      ratio: Math.min(Math.max(ratio, SCAN_RATIO_RANGE.min), SCAN_RATIO_RANGE.max),
    };
  }

  function profileOf(side: Eye): ScanProfile {
    return normalizeScanProfile(s.state.scan_profiles[side], scanProfileFromState(s.state));
  }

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

  const readZigzagAmplitudes = (profiles: Record<Eye, ScanProfile>) => ({
    L: { zigzag_amp_x: profiles.L.zigzag_amp_x, zigzag_amp_y: profiles.L.zigzag_amp_y },
    R: { zigzag_amp_x: profiles.R.zigzag_amp_x, zigzag_amp_y: profiles.R.zigzag_amp_y },
  });
  let profileZigzagAmplitudes = readZigzagAmplitudes(s.state.scan_profiles);
  const readZigzagTiming = (profiles: Record<Eye, ScanProfile>) => {
    const timing = (profile: ScanProfile) => ({
      zigzag_period_us: profile.zigzag_period_us,
      zigzag_row_duration_us: profile.zigzag_row_duration_us,
      zigzag_row_blank_us: profile.zigzag_row_blank_us,
      zigzag_flyback_blank_us: profile.zigzag_flyback_blank_us,
    });
    return { L: timing(profiles.L), R: timing(profiles.R) };
  };
  let previousZigzagTiming = readZigzagTiming(s.state.scan_profiles);

  function editSharedZigzagAmplitude(key: typeof ZIGZAG_AMPLITUDE_KEYS[number]): void {
    if (validGain(s.state[key]) && s.state[key] !== profileZigzagAmplitudes.L[key]) {
      zigzagAmplitudeManual.L[key] = true;
      if (s.state.scan_synced) zigzagAmplitudeManual.R[key] = true;
    }
    publishScanGeometry();
    saveScan();
  }

  const readAmplitudes = (profiles: Record<Eye, ScanProfile>) => ({ L: profiles.L.scan_amp, R: profiles.R.scan_amp });
  let profileAmplitudes = readAmplitudes(s.state.scan_profiles);

  /** Sets a state key, telling its writer only when the value is not the one written. */
  function tell<K extends keyof typeof s.state>(key: K, value: (typeof s.state)[K], by?: Author): void {
    if (!same(value, s.state[key])) s.setState(key, value, by);
  }

  function acceptScanProfiles(requested: Record<Eye, ScanProfile>, by?: Author): boolean {
    const rates = scanMaxRates;
    const limit = (side: Eye) => rates
      ? clampScanProfileHz(requested[side], scanMaxHz(rates, s.state.scan_synced, side))
      : requested[side];
    const L = limit("L"), R = limit("R");
    const profiles = L === requested.L && R === requested.R ? requested : { L, R };
    const previous = s.state.scan_profiles;
    profileZigzagAmplitudes = readZigzagAmplitudes(profiles);
    previousZigzagTiming = readZigzagTiming(profiles);
    profileAmplitudes = readAmplitudes(profiles);
    tell("scan_profiles", profiles, by);
    for (const key of SCAN_PROFILE_KEYS) tell(key, L[key] as never, by);
    return !same(profiles, previous);
  }

  /** The operator's or an accessory's settings for both eyes. */
  function editScanProfiles(profiles: Record<Eye, ScanProfile>, by: Author): void {
    for (const side of EYES) {
      for (const key of ZIGZAG_AMPLITUDE_KEYS) {
        if (validGain(profiles?.[side]?.[key]) && profiles[side][key] !== profileZigzagAmplitudes[side][key])
          zigzagAmplitudeManual[side][key] = true;
      }
    }
    if (s.state.scan_synced) zigzagAmplitudeManual.R = { ...zigzagAmplitudeManual.L };
    if (EYES.some(side => profiles?.[side]?.scan_amp !== profileAmplitudes[side])) amplitudeManual = true;
    const fallback = scanProfileFromState(s.state);
    const normalized = {
      L: normalizeScanProfile(profiles?.L, { ...fallback, ...previousZigzagTiming.L }),
      R: normalizeScanProfile(profiles?.R, { ...fallback, ...previousZigzagTiming.R }),
    };
    for (const side of EYES)
      if (!isScanMode(normalized[side].scan_mode)) normalized[side].scan_mode = "ellipse";
    if (s.state.scan_synced) normalized.R = scanProfileFromState(normalized.L);
    acceptScanProfiles(normalized, by);
    saveScan();
    publishScanGeometry();
  }

  function reconcileScanProfiles(): boolean {
    const profiles = s.state.scan_profiles;
    const left = normalizeScanProfile(s.state, profiles.L);
    if (JSON.stringify(left) === JSON.stringify(profiles.L)) return acceptScanProfiles(profiles);
    return acceptScanProfiles(s.state.scan_synced ? splitScanProfiles(left) : { ...profiles, L: left });
  }

  function syncScanProfiles(linked: boolean, source: Eye, by: Author): void {
    if (linked) {
      zigzagAmplitudeManual = { L: { ...zigzagAmplitudeManual[source] }, R: { ...zigzagAmplitudeManual[source] } };
      const profile = normalizeScanProfile(s.state.scan_profiles[source], scanProfileFromState(s.state));
      acceptScanProfiles(withZigzagDefaults(splitScanProfiles(profile), true), by);
    } else acceptScanProfiles(withZigzagDefaults(s.state.scan_profiles, false), by);
    saveScan();
    publishScanGeometry();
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
        set: (profiles: Record<Eye, ScanProfile>) => {
          profileZigzagAmplitudes = readZigzagAmplitudes(profiles);
          previousZigzagTiming = readZigzagTiming(profiles);
          profileAmplitudes = readAmplitudes(profiles);
          tell("scan_profiles", profiles);
          for (const key of SCAN_PROFILE_KEYS) tell(key, profiles.L[key] as never);
        },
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

  let loaded: Promise<void> | null = null;
  /** Loads what was saved, once. */
  function load(): Promise<void> {
    if (!loaded && s.state.scan_amp !== mirrorLink.state.scan_amp) amplitudeManual = true;
    return loaded ??= preferences.load();
  }

  /** Brings the profiles and the older keys together before they are drawn. */
  function takeEdits(): void {
    if (reconcileScanProfiles()) saveScan();
  }

  function resetZigzagAmplitude(side: Eye, key: typeof ZIGZAG_AMPLITUDE_KEYS[number], by: Author): void {
    if (s.state.scan_synced) {
      zigzagAmplitudeManual.L[key] = false;
      zigzagAmplitudeManual.R[key] = false;
    } else zigzagAmplitudeManual[side][key] = false;
    acceptScanProfiles(withZigzagDefaults(s.state.scan_profiles, s.state.scan_synced), by);
    saveScan();
    publishScanGeometry();
  }

  /** The amplitudes the foveas' field of view gives, where none was set by hand. */
  function takeDefaults(fov: { x: number; y: number }[]): void {
    const intrinsicAmplitudeMax = maximumScanAmplitude(fov[0].y, fov[1].y) ?? SCAN_AMP_RANGE.max;
    const defaultAmplitude = defaultScanAmplitude(fov[0].y, fov[1].y) ?? mirrorLink.state.scan_amp;
    amplitudeMax = Math.max(
      SCAN_AMP_RANGE.max,
      intrinsicAmplitudeMax,
      defaultAmplitude,
      amplitudeManual ? s.state.scan_amp : 0,
      s.state.scan_profiles.L.scan_amp,
      s.state.scan_profiles.R.scan_amp,
    );
    if (!amplitudeManual) {
      s.setState("scan_amp", defaultAmplitude);
      s.setState("scan_profiles", {
        L: { ...s.state.scan_profiles.L, scan_amp: defaultAmplitude },
        R: { ...s.state.scan_profiles.R, scan_amp: defaultAmplitude },
      });
    }
    const angularDefaults = fov.map(({ x, y }) => [defaultZigzagAmplitude(x), defaultZigzagAmplitude(y)]);
    const fallback = [mirrorLink.state.zigzag_amp_x, mirrorLink.state.zigzag_amp_y] as const;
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
    const zigzagProfiles = withZigzagDefaults(s.state.scan_profiles, s.state.scan_synced);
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
  function takeDisplay(profiles: Record<Eye, EyeDisplayProfile>, by: Author): { rectifyChanged: boolean; gainsChanged: boolean } {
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

  const watch: SessionDefinition<typeof mirrorLink>["watch"] = {
    // Pattern SHAPE (spec §scan-patterns): live while scanning — the drawn
    // geometry republishes and the changed lanes restart against the run's
    // reference phase (throttled). Out-of-range values are clamped and written back, so the
    // pane never shows a value the scan does not run (a server write fires
    // no watch — the republish below covers it).
    scan_amp(v) {
      amplitudeManual = true;
      const a = Number.isFinite(v)
        ? Math.min(Math.max(v, SCAN_AMP_RANGE.min), amplitudeMax)
        : SCAN_AMP_RANGE.min;
      if (a !== v) s.setState("scan_amp", a);
      saveScan();
      publishScanGeometry();
    },
    scan_ratio(v) {
      saveScan();
      const r = Number.isFinite(v)
        ? Math.min(Math.max(v, SCAN_RATIO_RANGE.min), SCAN_RATIO_RANGE.max)
        : SCAN_RATIO_RANGE.max;
      if (r !== v) s.setState("scan_ratio", r);
      publishScanGeometry();
    },
    scan_axis_deg(v) {
      saveScan();
      const d = normalizeAxisDeg(v);
      if (d !== v) s.setState("scan_axis_deg", d);
      publishScanGeometry();
    },
    saw_window(v) {
      saveScan();
      const w = windowFrom(v);
      if (!sameWindowValue(w, v)) s.setState("saw_window", w);
      publishScanGeometry();
    },
    scan_phase(v) {
      const p = normalizeScanPhase(v);
      if (p !== v) s.setState("scan_phase", p);
      saveScan();
      publishScanGeometry();
    },
    scan_synced(synced, _key, by) {
      syncScanProfiles(synced, "L", by);
    },
    alternating() { publishScanGeometry(); saveScan(); },
    zigzag_period_us(value) {
      const period = scanProfileFromState(s.state).zigzag_period_us;
      if (value !== period) s.setState("zigzag_period_us", period);
    },
    zigzag_row_duration_us() { publishScanGeometry(); saveScan(); },
    zigzag_row_blank_us() { publishScanGeometry(); saveScan(); },
    zigzag_flyback_blank_us() { publishScanGeometry(); saveScan(); },
    zigzag_batch_rows() { publishScanGeometry(); saveScan(); },
    zigzag_ambient() { publishScanGeometry(); saveScan(); },
    zigzag_rows() { publishScanGeometry(); saveScan(); },
    zigzag_amp_x() { editSharedZigzagAmplitude("zigzag_amp_x"); },
    zigzag_amp_y() { editSharedZigzagAmplitude("zigzag_amp_y"); },
    zigzag_row_phase() { publishScanGeometry(); saveScan(); },
    zigzag_phase() { publishScanGeometry(); saveScan(); },
    scan_profiles(profiles, _key, by) {
      editScanProfiles(profiles, by);
    },
    scan_hz(v) {
      const hz = scanProfileFromState(s.state).scan_hz;
      if (hz !== v) s.setState("scan_hz", hz);
      publishScanGeometry();
      saveScan();
    },
    scan_mode(m) {
      if (!isScanMode(m)) s.setState("scan_mode", "ellipse");
      saveScan();
      publishScanGeometry();
    },
  };

  return {
    enter, tell, preferences, load, takeEdits, takeDefaults, limitRate, watch,
    scanMode, patternParams, planFor,
    editScanProfiles, reconcileScanProfiles, setScanLinked, resetZigzagAmplitude,
    setDisplayProfiles, editDisplay, editDisplays, saveDisplay,
  };
}

export type ScanSettings = ReturnType<typeof createScanSettings>;
