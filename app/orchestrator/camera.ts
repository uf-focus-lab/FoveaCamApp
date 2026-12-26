// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Orchestrator-side camera helpers shared by the camera-owning sessions
// (live-view, manage-cameras, calibration): config persistence and enumeration.

import type { Camera } from "core/Aravis";
import { getCameraKey, initCamera } from "@lib/camera-config";
import type { CameraInfo } from "@lib/orchestrator/contracts";
import type { CameraIdentities } from "@lib/orchestrator/instance-messages";
import { errorLine } from "@lib/util/errors";
import { rigAllowed } from "./hardware-gate.js";
import { read } from "./store-hub.js";

/** Store path for a camera's persisted config. Accepts a live `Camera` or
 *  just its identity fields (e.g. a `CameraInfo` from `listCameraInfo()`) —
 *  callers that only need to read a stored value (like a role, to decide
 *  whether to open the camera at all) don't need to open it first. */
export const cameraConfigPath = (
  camera: Pick<Camera, "vendor" | "model" | "serial">,
) => ["cameras", getCameraKey(camera)];

/** Plain, serializable camera descriptor. */
export const cameraInfo = (c: Camera): CameraInfo => ({
  serial: c.serial,
  model: c.model,
  vendor: c.vendor,
});

let library: Promise<typeof import("core/Aravis")> | null = null;
const aravis = () => (library ??= import("core/Aravis"));

/** What each connected camera said it is, by device id. MAIN holds it for its lifetime and
 *  hands it to every process that lists cameras; it is never stored. */
let identities: CameraIdentities = JSON.parse(process.env.FOVEA_CAMERA_IDENTITIES ?? "{}");
/** The serial the bus lists for each device. */
let listedSerials = new Map<string, string>();
/** How often a camera reported another serial than the bus lists for it. */
export const serialCheck = { opened: 0, differed: 0 };

function know(next: CameraIdentities): void {
  const changed = Object.keys({ ...identities, ...next }).some((id) => identities[id]?.serial !== next[id]?.serial);
  identities = next;
  if (changed) process.parentPort?.postMessage({ type: "camera:identities", identities });
}

/** Opens the device, or rejects with the reason; counts whether the bus named its serial. */
export async function openDevice(id: string): Promise<Camera> {
  const { Camera } = await aravis();
  const camera = await Camera.open(id);
  const listed = listedSerials.get(id);
  serialCheck.opened++;
  if (listed !== camera.serial) {
    serialCheck.differed++;
    console.warn(`[camera] ${id}: the bus lists serial "${listed}", the camera reports "${camera.serial}"`);
  }
  return camera;
}

/** Devices on the bus that could not say what they are, with the reason. */
let unidentified = new Map<string, { why: string; since: number }>();
/** Those that have been so for `ms`. */
export const unidentifiedCameras = (ms = 0): string[] =>
  [...unidentified.values()].flatMap(({ why, since }) => (performance.now() - since >= ms ? why : []));

const HELD = /claim|busy|access|in use|control/i;
/** Names a camera that did not open. */
export function notOpened(serial: string, error: unknown): string {
  const why = errorLine(error);
  return `Camera ${serial} did not open: ${HELD.test(why) ? "in use by another program" : why}`;
}

async function listConnected(): Promise<Map<string, CameraInfo>> {
  const { Camera } = await aravis();
  const devices = await Camera.devices();
  listedSerials = new Map(devices.map(({ id, serial }) => [id, serial]));
  const found = new Map<string, CameraInfo>(), unknown: typeof unidentified = new Map();
  for (const { id, serial } of devices) {
    if (identities[id]) {
      found.set(id, identities[id]);
      continue;
    }
    const camera = await openDevice(id).catch((error) => void unknown.set(id, { why: notOpened(serial, error), since: unidentified.get(id)?.since ?? performance.now() }));
    if (!camera) continue;
    try {
      found.set(id, cameraInfo(camera));
    } finally {
      camera.release();
    }
  }
  unidentified = unknown;
  know(Object.fromEntries(found));
  return found;
}

let listing: Promise<Map<string, CameraInfo>> | null = null;

/** The connected cameras by device id. Opens only a device not seen since it was plugged in,
 *  to read what it is; callers at the same time share one listing. */
export function connectedCameras(): Promise<Map<string, CameraInfo>> {
  if (!rigAllowed()) return Promise.resolve(new Map());
  return (listing ??= listConnected().finally(() => (listing = null)));
}

/** The device said it is another camera: the next listing asks it again. */
export function forgetIdentity(id: string): void {
  const { [id]: _, ...rest } = identities;
  know(rest);
}

export const listCameraInfo = async (): Promise<CameraInfo[]> => [...(await connectedCameras()).values()];

/**
 * Restore a camera's persisted config (pixel format, frame rate, exposure,
 * gain). Must run before acquisition starts — pixel format changes the payload
 * size and is locked once streaming.
 */
export async function applyStoredConfig(camera: Camera): Promise<void> {
  const config = await read<Partial<Camera>>(cameraConfigPath(camera), {});
  // A just-released handle for this same device may still be streaming for a
  // beat (the acquisition stop runs on the OLD stream's native thread) — and
  // while the device holds TLParamsLocked, every config write bounces with
  // USB3Vision access-denied. Retry the apply across that window rather than
  // continuing on a half-configured camera.
  const deadline = Date.now() + 3000;
  for (;;) {
    let applied = false;
    try {
      initCamera(camera, config); // swallows pixel-format failures (warns)
      applied =
        config.pixel_format === undefined ||
        camera.pixel_format === config.pixel_format;
    } catch {
      // Another setter hit the locked device — retry below.
    }
    if (applied) return;
    if (Date.now() >= deadline) {
      console.error(
        `[registry] stored config could not be fully applied for ${camera.serial}` +
          ` (device still locked? wanted pixel_format=${config.pixel_format},` +
          ` have ${camera.pixel_format})`,
      );
      return; // warn-and-continue on final failure
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

