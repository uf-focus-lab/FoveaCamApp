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

/** The camera may refuse the bounds of a value it does not have now: they only place the disabled slider. */
function heldRange(camera: ValuesCamera, key: CameraValueKey, value: number) {
  try {
    const { min, max } = camera[`${key}_range`];
    if (max > min) return { min, max };
  } catch { /* no bounds either */ }
  return { min: value / 2, max: value * 2 };
}

type OwnValue = Omit<CameraValue, "other" | "timedBy">;

/** `holder`: who holds the value now; `own`: the camera's own, which comes back after. A trigger-width
 *  exposure has no value meanwhile: the own one stands in for it. */
export function readCameraValue(camera: ValuesCamera, key: CameraValueKey, holder: string | null, own?: { value?: number; auto?: AutoMode }): OwnValue | null {
  try {
    if (camera[AVAILABLE[key]] === false) {
      if (!holder || own?.value === undefined) return null;
      return { value: own.value, ...heldRange(camera, key, own.value), holder, auto: own.auto ?? null };
    }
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

export type FoveaRole = "L" | "R";
/** The other camera of the fovea pair; null for a camera that is not one of exactly two. */
export function otherFovea(serial: string, roles: ReadonlyMap<string, string | undefined>): { serial: string; role: FoveaRole } | null {
  const pair = [...roles].filter((each): each is [string, FoveaRole] => each[1] === "L" || each[1] === "R");
  if (pair.length !== 2 || pair[0]![1] === pair[1]![1] || !pair.some(([each]) => each === serial)) return null;
  const [other, role] = pair.find(([each]) => each !== serial)!;
  return { serial: other, role };
}

/** The cameras an edit made on the tile of `serial` sets. */
export const editedCameras = (serial: string, other: string | null, synced: boolean): string[] =>
  other && synced ? [serial, other] : [serial];

/** What every one of the cameras can be set to. */
export function sharedRange(ranges: { min: number; max: number }[]): { min: number; max: number } {
  return { min: Math.max(...ranges.map(({ min }) => min)), max: Math.min(...ranges.map(({ max }) => max)) };
}

/** One edit on every camera, the first one's found value included when auto ends. Returns what to
 *  save of each camera that took it, and why the others did not. */
export function writeCameraValues<T extends ValuesCamera & { serial: string }>(cameras: T[], key: CameraValueKey, { value, auto }: { value?: number; auto?: AutoMode }) {
  const taken: { camera: T; patch: Record<string, unknown> }[] = [], refused: string[] = [];
  const range = cameras.length > 1 && value !== undefined ? sharedRange(cameras.map((camera) => camera[`${key}_range`])) : null;
  let next = range ? Math.min(Math.max(value!, range.min), range.max) : value;
  for (const camera of cameras) {
    try {
      const patch = writeCameraValue(camera, key, { value: next, auto });
      taken.push({ camera, patch });
      next ??= patch[key] as number | undefined;
    } catch (error) {
      refused.push(`Camera ${camera.serial} did not take the ${key}: ${errorLine(error)}`);
    }
  }
  return { taken, refused };
}

/** As {@link writeCameraValues}, but every camera or none: when one refuses, the others get their exposure back. */
export function writeOneExposure<T extends ValuesCamera & { serial: string }>(cameras: T[], edit: { value?: number; auto?: AutoMode }) {
  const before = new Map(cameras.map((camera) => [camera, camera.exposure]));
  const { taken, refused } = writeCameraValues(cameras, "exposure", edit);
  if (!refused.length) return { taken, refused };
  const back = taken.flatMap(({ camera }) => writeCameraValues([camera], "exposure", { value: before.get(camera)! }).refused);
  return { taken: [], refused: [...refused, ...back] };
}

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
