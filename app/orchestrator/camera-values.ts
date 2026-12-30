// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Reads and writes the exposure and gain of an open camera, and saves them as its own setting.
// spec: docs/spec/application/camera-controls.md

import type { Camera } from "core/Aravis";
import type { AutoMode } from "@lib/camera-config";
import type { CameraValue, CameraValueKey } from "@lib/orchestrator/camera-contract";
import { errorLine } from "@lib/util/errors";
import { report } from "./diagnostics.js";
import { update } from "./store-hub.js";

export type ValuesCamera = Pick<Camera, "exposure" | "exposure_range" | "exposure_auto" | "exposure_auto_available" |
  "exposure_time_available" | "gain" | "gain_range" | "gain_auto" | "gain_auto_available" | "gain_available">;

const AVAILABLE = { exposure: "exposure_time_available", gain: "gain_available" } as const;

export function readCameraValue(camera: ValuesCamera, key: CameraValueKey, holder: string | null): CameraValue | null {
  try {
    if (camera[AVAILABLE[key]] === false) return null;
    const { min, max } = camera[`${key}_range`], value = camera[key];
    if (!(max > min) || !Number.isFinite(value)) return null;
    return { value, min, max, holder, auto: camera[`${key}_auto_available`] ? camera[`${key}_auto`] : null };
  } catch {
    return null; // no such feature, or the camera is closing
  }
}

/** Writes the value, or who sets it; returns what to save. A value takes the camera out of auto,
 *  and "Off" alone keeps the value the camera found. */
export function writeCameraValue(camera: ValuesCamera, key: CameraValueKey, { value, auto = "Off" }: { value?: number; auto?: AutoMode }): Record<string, unknown> {
  const mode = `${key}_auto` as const, hasAuto = camera[`${key}_auto_available`];
  if (auto !== "Off") {
    if (!hasAuto) throw new Error(`The camera has no auto ${key}`);
    camera[mode] = auto;
    return { [mode]: auto };
  }
  if (value !== undefined && !Number.isFinite(value)) throw new Error(`${value} is no ${key}`);
  if (hasAuto && camera[mode] !== "Off") camera[mode] = "Off";
  const { min, max } = camera[`${key}_range`];
  const next = value === undefined ? camera[key] : Math.min(Math.max(value, min), max);
  if (value !== undefined) camera[key] = next;
  return { ...(hasAuto && { [mode]: "Off" }), [key]: next };
}

/** The other camera of the fovea pair; null for a camera that is not one of exactly two. */
export function otherFovea(serial: string, roles: ReadonlyMap<string, string | undefined>): string | null {
  const pair = [...roles].filter(([, role]) => role === "L" || role === "R");
  if (pair.length !== 2 || pair[0]![1] === pair[1]![1] || !pair.some(([each]) => each === serial)) return null;
  return pair.find(([each]) => each !== serial)![0];
}

/** The cameras an edit made on the tile of `serial` sets. */
export const editedCameras = (serial: string, other: string | null, synced: boolean): string[] =>
  other && synced ? [serial, other] : [serial];

// --- saving -------------------------------------------------------------------

/** After the last of a drag's edits. */
const SAVE_MS = 300;
type Unsaved = { path: string[]; patch: Record<string, unknown>; timer: ReturnType<typeof setTimeout> };
const unsaved = new Map<string, Unsaved>();
let saving: Promise<unknown> = Promise.resolve();

export function saveCameraValue(serial: string, path: string[], patch: Record<string, unknown>): void {
  const before = unsaved.get(serial);
  clearTimeout(before?.timer);
  unsaved.set(serial, { path, patch: { ...before?.patch, ...patch }, timer: setTimeout(() => save(serial), SAVE_MS) });
}

/** Forgets edits not saved yet: something else has just set the camera. */
export function dropCameraValues(serial: string): void {
  clearTimeout(unsaved.get(serial)?.timer);
  unsaved.delete(serial);
}

function save(serial: string): void {
  const edit = unsaved.get(serial);
  if (!edit) return;
  dropCameraValues(serial);
  saving = Promise.all([saving, update(edit.path, edit.patch).catch((error) => report("cameras", `Not saved: ${errorLine(error)}`))]);
}

/** Resolves once every edit is saved. */
export async function flushCameraValues(): Promise<void> {
  for (const serial of [...unsaved.keys()]) save(serial);
  await saving;
}
