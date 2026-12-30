// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Exposure and gain of the cameras the app has open, for the menu of any of its tiles.
// spec: docs/spec/application/camera-controls.md

import type { Camera } from "core/Aravis";
import { APP_CONFIG_PATH, DEFAULT_FOVEA_SYNC } from "@lib/config-schema";
import { cameras, type CameraValueKey, type CameraValues } from "@lib/orchestrator/camera-contract";
import { appById } from "@lib/windows";
import { cameraConfigPath } from "../camera.js";
import { holdsCameraValue, ownsCameraValue } from "../camera-settings.js";
import { editedCameras, flushCameraValues, otherFovea, readCameraValue, saveCameraValue, writeCameraValue } from "../camera-values.js";
import { openCamera, openCameras } from "../registry.js";
import { defineSession, type ServerSession } from "../runtime.js";
import { read, update } from "../store-hub.js";

/** The cameras an edit on the tile of `serial` sets, that one first, and whether a pair is synced. */
async function reach(serial: string): Promise<{ edited: string[]; synced: boolean | null }> {
  const roles = await Promise.all(openCameras().map(async (camera) =>
    [camera.serial, (await read<{ role?: string }>(cameraConfigPath(camera), {})).role] as const));
  const other = otherFovea(serial, new Map(roles));
  const { fovea_sync: on = DEFAULT_FOVEA_SYNC } = await read<{ fovea_sync?: boolean }>(APP_CONFIG_PATH, {});
  return { edited: editedCameras(serial, other, on), synced: other ? on : null };
}

export function camerasSession(app: string | undefined): ServerSession<typeof cameras> {
  const title = (app && appById(app)?.title) || "The app";
  const held = (edited: string[], key: CameraValueKey) => edited.some((serial) => holdsCameraValue(serial, key));
  /** The value of the tile's own camera; held while any camera that an edit would set is. */
  const answer = (camera: Camera, { edited, synced }: Awaited<ReturnType<typeof reach>>): CameraValues => {
    const value = (key: CameraValueKey) => ownsCameraValue(camera.serial, key) ? null
      : readCameraValue(camera, key, held(edited, key) ? title : null);
    return { exposure: value("exposure"), gain: value("gain"), synced };
  };
  return defineSession("cameras", cameras, () => ({
    commands: {
      async cameraValues({ serial }) {
        const reached = await reach(serial), camera = openCamera(serial);
        return camera && answer(camera, reached);
      },
      async setCameraValue({ serial, key, value, auto }) {
        const reached = await reach(serial), camera = openCamera(serial);
        if (!camera) throw new Error(`Camera ${serial} is not open`);
        if (held(reached.edited, key) || reached.edited.some((each) => ownsCameraValue(each, key)))
          throw new Error(`${title} sets the ${key} of camera ${serial}`);
        for (const each of reached.edited.map(openCamera))
          if (each) saveCameraValue(each.serial, cameraConfigPath(each), writeCameraValue(each, key, { value, auto }));
        return answer(camera, reached);
      },
      setFoveaSync: ({ on }) => update(APP_CONFIG_PATH, { fovea_sync: on }),
    },
    idle: flushCameraValues,
  }));
}
