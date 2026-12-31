// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Exposure and gain of the cameras the app has open, for the menu of any of its tiles.
// spec: docs/spec/application/camera-controls.md

import type { Camera } from "core/Aravis";
import { APP_CONFIG_PATH, DEFAULT_FOVEA_SYNC } from "@lib/config-schema";
import { cameras, type CameraValueKey, type CameraValues } from "@lib/orchestrator/camera-contract";
import { appById } from "@lib/windows";
import { cameraConfigPath } from "../camera.js";
import { exposureFollower, holdsCameraValue, ownsCameraValue, recordedCameraSettings } from "../camera-settings.js";
import { editedCameras, flushCameraValues, otherFovea, readCameraValue, saveCameraValue, sharedRange, writeCameraValues, writeOneExposure, type FoveaRole } from "../camera-values.js";
import { openCamera, openCameras } from "../registry.js";
import { defineSession, type ServerSession } from "../runtime.js";
import { read, update } from "../store-hub.js";

type Reach = { edited(key: CameraValueKey): string[]; synced: boolean | null; role?: FoveaRole };
/** What times itself by this value of the camera now. */
const followerOf = (serial: string, key: CameraValueKey) => key === "exposure" ? exposureFollower(serial) : undefined;
/** The cameras an edit on the tile of `serial` sets, that one first, and the role of the other. */
async function reach(serial: string): Promise<Reach> {
  const [{ fovea_sync: on = DEFAULT_FOVEA_SYNC }, ...roles] = await Promise.all([read<{ fovea_sync?: boolean }>(APP_CONFIG_PATH, {}),
    ...openCameras().map(async (camera) => [camera.serial, (await read<{ role?: string }>(cameraConfigPath(camera), {})).role] as const)]);
  const other = otherFovea(serial, new Map(roles));
  return { edited: (key) => editedCameras(serial, other?.serial ?? null, on || !!followerOf(serial, key)), synced: other && on, role: other?.role };
}

const ownOf = (serial: string, key: CameraValueKey) => {
  const own = recordedCameraSettings(serial);
  return own && { value: own[key], auto: own[`${key}_auto`] };
};
const formatOf = (camera: Camera): string | null => {
  try { return camera.pixel_format; } catch { return null; }
};

export function camerasSession(app: string | undefined): ServerSession<typeof cameras> {
  const title = (app && appById(app)?.title) || "The app";
  const held = (edited: string[], key: CameraValueKey) => edited.some((serial) => holdsCameraValue(serial, key));
  /** The value of the tile's own camera; held while any camera that an edit would set is. */
  const answer = (camera: Camera, { edited, synced, role }: Reach): CameraValues => {
    const value = (key: CameraValueKey) => {
      if (ownsCameraValue(camera.serial, key)) return null;
      const cameras = edited(key);
      const own = readCameraValue(camera, key, held(cameras, key) ? title : null, ownOf(camera.serial, key));
      const partner = cameras[1] ? openCamera(cameras[1]) : null, theirs = partner && readCameraValue(partner, key, null);
      return own && { ...own, timedBy: followerOf(camera.serial, key)?.name ?? null, ...(theirs && sharedRange([own, theirs])),
        other: theirs && role ? { role, value: theirs.value, auto: theirs.auto } : null };
    };
    return { exposure: value("exposure"), gain: value("gain"), synced, format: formatOf(camera) };
  };
  return defineSession("cameras", cameras, () => ({
    commands: {
      async cameraValues({ serial }) {
        const reached = await reach(serial), camera = openCamera(serial);
        return camera && answer(camera, reached);
      },
      async setCameraValue({ serial, key, value, auto }) {
        const reached = await reach(serial), edited = reached.edited(key), follower = followerOf(serial, key);
        const open = edited.map((each) => {
          const camera = openCamera(each);
          if (!camera) throw new Error(`Camera ${each} is not open`);
          if (ownsCameraValue(each, key) || holdsCameraValue(each, key)) throw new Error(`${title} sets the ${key} of camera ${each}`);
          return camera;
        });
        if (follower && auto && auto !== "Off") throw new Error(`No auto exposure: ${follower.name} is timed by it`);
        const write = () => {
          const { taken, refused } = follower ? writeOneExposure(open, { value, auto }) : writeCameraValues(open, key, { value, auto });
          for (const { camera, patch } of taken) saveCameraValue(camera.serial, cameraConfigPath(camera), patch);
          return refused;
        };
        const refused = follower ? await follower.change(write) : write();
        if (refused.length) throw new Error(refused.join("; "));
        return answer(open[0]!, reached);
      },
      setFoveaSync: ({ on }) => update(APP_CONFIG_PATH, { fovea_sync: on }),
    },
    idle: flushCameraValues,
  }));
}
