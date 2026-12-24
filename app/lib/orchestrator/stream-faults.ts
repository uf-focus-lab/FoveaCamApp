// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Role } from "@lib/camera-config";

/** The device error of each camera whose stream failed. */
export type StreamFaults = Partial<Record<Role, string>>;

const CAMERA: [Role, string][] = [["L", "Left"], ["C", "Center"], ["R", "Right"]];

/** One line per failed camera: its name, and the name with the device error. */
export const streamFaultLines = (faults: StreamFaults) => CAMERA.flatMap(([role, name]) =>
  faults[role] ? [{ text: `${name} camera failed`, title: `${name} camera failed: ${faults[role]}` }] : []);
