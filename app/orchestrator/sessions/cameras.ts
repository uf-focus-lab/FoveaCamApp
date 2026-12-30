// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Exposure and gain of the cameras the app has open, for the menu of any of its tiles.
// spec: docs/spec/application/camera-controls.md

import { cameras, type CameraValueKey, type CameraValues } from "@lib/orchestrator/camera-contract";
import { appById } from "@lib/windows";
import { cameraConfigPath } from "../camera.js";
import { holdsCameraValue, ownsCameraValue } from "../camera-settings.js";
import { flushCameraValues, readCameraValue, saveCameraValue, writeCameraValue, type ValuesCamera } from "../camera-values.js";
import { openCamera } from "../registry.js";
import { defineSession, type ServerSession } from "../runtime.js";

export function camerasSession(app: string | undefined): ServerSession<typeof cameras> {
  const title = (app && appById(app)?.title) || "The app";
  const read = (camera: ValuesCamera & { serial: string }, key: CameraValueKey) => ownsCameraValue(camera.serial, key) ? null
    : readCameraValue(camera, key, holdsCameraValue(camera.serial, key) ? title : null);
  const values = (serial: string): CameraValues | null => {
    const camera = openCamera(serial);
    return camera && { exposure: read(camera, "exposure"), gain: read(camera, "gain") };
  };
  return defineSession("cameras", cameras, () => ({
    commands: {
      cameraValues: ({ serial }) => values(serial),
      setCameraValue({ serial, key, value, auto }) {
        const camera = openCamera(serial);
        if (!camera) throw new Error(`Camera ${serial} is not open`);
        if (ownsCameraValue(serial, key) || holdsCameraValue(serial, key)) throw new Error(`${title} sets the ${key} of camera ${serial}`);
        saveCameraValue(serial, cameraConfigPath(camera), writeCameraValue(camera, key, { value, auto }));
        return values(serial)!;
      },
    },
    idle: flushCameraValues,
  }));
}
