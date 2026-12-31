// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The exposure and gain of the cameras an app has open.
// spec: docs/spec/application/camera-controls.md

import type { AutoMode } from "../camera-config.js";
import { cmd, defineContract } from "./protocol.js";

export type CameraValueKey = "exposure" | "gain";

/** Exposure in µs, gain in dB. */
export type CameraValue = {
  value: number;
  min: number;
  max: number;
  /** Whether the camera sets it by itself, once or all the time; null where it cannot. */
  auto: AutoMode | null;
  /** The app whose run holds it now; null while it is free. */
  holder: string | null;
  /** Why Auto and Auto once cannot be switched on now; null when they can. */
  autoBlocked: string | null;
  /** The same value of the other fovea camera while the two are synced. */
  other: { role: "L" | "R"; value: number; auto: AutoMode | null } | null;
};
/** A value is null when the operator cannot set it here: the camera lacks it, or the app has its own control for it. */
export type CameraValues = Record<CameraValueKey, CameraValue | null> & {
  /** Whether an edit sets both fovea cameras; null for a camera that is not one of a pair. */
  synced: boolean | null;
  /** The camera's pixel format; null when it does not tell. */
  format: string | null;
};

export const cameras = defineContract({
  hardware: true,
  state: {},
  telemetry: {},
  frames: [] as const,
  commands: {
    /** Null for a camera that is not open. */
    cameraValues: cmd<{ serial: string }, CameraValues | null>(),
    /** Set a value, or who sets it, on the running camera and save it as the camera's own
     *  setting; of both foveas while they are synced. Refused while the app sets it; an
     *  error that names the camera when only one of two took it. */
    setCameraValue: cmd<{ serial: string; key: CameraValueKey; value?: number; auto?: AutoMode }, CameraValues>(),
    /** One setting for every app. Writes no camera. */
    setFoveaSync: cmd<{ on: boolean }, void>(),
  },
});
