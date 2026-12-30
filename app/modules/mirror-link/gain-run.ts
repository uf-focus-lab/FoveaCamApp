// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Each eye has the gain of what it is doing, and gets its own back at the end.
// Its writes run on the caller's timing queue, so they never interleave with
// camera arming. spec: docs/spec/application/mirror-link.md#gain

import { EYES, type Eye } from "@lib/eyes";
import { errorLine } from "@lib/util/errors";
import { cameraSettingsRestored, ownCameraValues, recordCameraSettings } from "@orchestrator/camera-settings";
import { report } from "@orchestrator/diagnostics";
import type { ResourceScope } from "@orchestrator/resource-session";
import type { ServerSession } from "@orchestrator/runtime";
import type { mirrorLink, ScanMode } from "./contract";
import { applyGain, intersectRanges, restoreGain, safeGain, snapshotGain, type GainCamera, type GainSnapshot } from "./gain";
import { normalizeDisplayProfile, validGain } from "./preferences";
import { SCAN_MODES } from "./scan";
import type { ScanSettings } from "./scan-settings";

/** What an eye is doing: idle, or the pattern it flies. */
export type GainContext = "preview" | ScanMode;
/** The pattern each eye flies, null while none does. */
export type Flies = Record<Eye, ScanMode> | null;

export interface GainRunDeps {
  s: Pick<ServerSession<typeof mirrorLink>, "state" | "telemetry">;
  settings: Pick<ScanSettings, "setDisplayProfiles" | "saveDisplay">;
  cameras(): Record<Eye, { camera: GainCamera & { serial: string }; reconfigure(write: () => void): Promise<unknown> }> | null;
  /** Told before and after a write: a picture exposed during it may show either gain. */
  writing(side: Eye): void;
  /** The session's one queue. */
  queue(op: () => Promise<void>): Promise<void>;
}

const NO_RANGE = { min: 0, max: 0 };

export function createGainRun({ s, settings, cameras, writing, queue }: GainRunDeps) {
  let allowed = false;
  const snapshots: Partial<Record<Eye, GainSnapshot>> = {};
  const written: Partial<Record<Eye, number>> = {};
  let sharedRange = NO_RANGE;
  const ranges = { L: NO_RANGE, R: NO_RANGE };

  function gainFor(context: GainContext, side: Eye): number | null {
    const profile = s.state.display_profiles[side];
    return context === "preview" ? profile.preview_gain : profile.scan_gains[context];
  }

  /** Snapshots both eyes, publishes their ranges and fills the gains never set from the
   *  cameras. Answers whether a preview gain differs from its camera's: a profile using
   *  the current gain need not disable auto gain. */
  function open(): boolean {
    const leases = cameras()!;
    allowed = true;
    // A camera with no gain surface records NO snapshot — restore then skips
    // it rather than writing a value we never read.
    for (const side of EYES) {
      const snap = safeGain(() => snapshotGain(leases[side].camera), null);
      if (snap) snapshots[side] = snap;
    }
    for (const side of EYES) ranges[side] = safeGain(() => leases[side].camera.gain_range, NO_RANGE);
    sharedRange = intersectRanges(ranges.L, ranges.R);
    s.telemetry({ gain_range: sharedRange, eye_gain_ranges: { ...ranges } });
    const seeds = {
      L: safeGain(() => leases.L.camera.gain, undefined),
      R: safeGain(() => leases.R.camera.gain, undefined),
    };
    const profiles = structuredClone(s.state.display_profiles);
    for (const side of EYES) {
      const seed = seeds[s.state.display_synced ? "L" : side];
      if (!validGain(seed)) continue;
      profiles[side].preview_gain ??= seed;
      for (const mode of SCAN_MODES)
        profiles[side].scan_gains[mode] ??= seed;
    }
    settings.setDisplayProfiles(profiles);
    return EYES.some(side => validGain(profiles[side].preview_gain) && profiles[side].preview_gain !== seeds[side]);
  }

  /** No gain is written from here on but the cameras' own. */
  function close(): void {
    allowed = false;
  }

  /** Takes the cameras' gains, to give them back when `scope` ends, however far the opening got. */
  async function attach(scope: Pick<ResourceScope, "defer">): Promise<void> {
    const owned = Object.values(cameras()!).map(({ camera }) => ownCameraValues(camera.serial, ["gain"]));
    scope.defer(() => {
      for (const end of owned) end();
      close();
      return queue(restore);
    });
    if (open()) await queue(() => apply(null));
  }

  async function applyEye(side: Eye, context: GainContext): Promise<void> {
    const lease = cameras()?.[side];
    const range = s.state.display_synced ? sharedRange : ranges[side];
    const value = gainFor(context, side);
    if (!lease || !allowed || !validGain(value) || range.min === range.max) return;
    const want = Math.min(Math.max(value, range.min), range.max);
    if (want !== value) {
      const before = s.state.display_profiles;
      const bounded = normalizeDisplayProfile(context === "preview" ? { preview_gain: want }
        : { scan_gains: { [context]: want } }, before[side]);
      settings.setDisplayProfiles(s.state.display_synced ? { L: bounded, R: structuredClone(bounded) } : { ...before, [side]: bounded });
      settings.saveDisplay();
    }
    if (written[side] !== want) await lease.reconfigure(() => {
      writing(side);
      const { gain, gain_auto } = snapshots[side] ??= snapshotGain(lease.camera);
      recordCameraSettings(lease.camera.serial, { gain, gain_auto });
      try { applyGain(lease.camera, want); }
      finally { writing(side); }
      written[side] = want;
    });
  }

  /** Both eyes' gain for what each does. */
  async function apply(flies: Flies): Promise<void> {
    for (const side of EYES) {
      try {
        await applyEye(side, flies?.[side] ?? "preview");
      } catch (e) {
        report("mirror-link", `${side} gain override failed: ${errorLine(e)}`, "warning");
      }
    }
  }

  let asked = false;
  /** Applies once the queue comes to it, however often it is asked before: the newest
   *  gain, for what the eyes fly by then. */
  function applySoon(flies: () => Flies): void {
    if (asked) return;
    asked = true;
    void queue(async () => {
      asked = false;
      await apply(flies());
    });
  }

  /** Gives both cameras their pre-session gain back, best-effort (the lease may be
   *  releasing). Runs AFTER the exposure restore. */
  async function restore(): Promise<void> {
    const leases = cameras();
    for (const side of EYES) {
      const snap = snapshots[side];
      delete written[side];
      if (!snap) continue;
      if (leases)
        try {
          const { camera } = leases[side];
          await leases[side].reconfigure(() => {
            restoreGain(camera, snap);
            cameraSettingsRestored(camera.serial, ["gain", "gain_auto"]);
          });
        } catch {
          // best-effort — the lease may already be releasing
        }
      delete snapshots[side];
    }
  }

  return { attach, close, applyEye, apply, applySoon, restore, gainFor };
}

export type GainRun = ReturnType<typeof createGainRun>;
