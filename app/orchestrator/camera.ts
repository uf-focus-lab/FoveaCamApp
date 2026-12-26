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
import { rigAllowed } from "./hardware-gate.js";
import { read, write } from "./store-hub.js";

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

/** What each camera ever seen says it is, by device id. */
const IDENTITIES = ["camera-identities"];
type Identities = Record<string, CameraInfo>;

async function listConnected(): Promise<Map<string, CameraInfo>> {
  const { Camera } = await import("core/Aravis");
  const known = await read<Identities>(IDENTITIES, {});
  const found = new Map<string, CameraInfo>(), learned: Identities = {};
  for (const id of await Camera.devices()) {
    if (known[id]) {
      found.set(id, known[id]);
      continue;
    }
    // A camera another process holds is not listed until it can say what it is.
    const camera = await Camera.open(id).catch(() => null);
    if (!camera) continue;
    try {
      found.set(id, (learned[id] = cameraInfo(camera)));
    } finally {
      camera.release();
    }
  }
  if (Object.keys(learned).length) await write(IDENTITIES, { ...known, ...learned });
  return found;
}

let listing: Promise<Map<string, CameraInfo>> | null = null;

/** The connected cameras by device id. Opens only a camera never seen before, to read what
 *  it is; callers at the same time share one listing. */
export function connectedCameras(): Promise<Map<string, CameraInfo>> {
  if (!rigAllowed()) return Promise.resolve(new Map());
  return (listing ??= listConnected().finally(() => (listing = null)));
}

/** The device behind `id` said it is another camera: the next listing asks it again. */
export async function forgetIdentity(id: string): Promise<void> {
  const { [id]: _, ...known } = await read<Identities>(IDENTITIES, {});
  await write(IDENTITIES, known);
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

