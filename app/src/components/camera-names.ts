// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The cameras in a report by the names the tiles have.

import { ROLE } from "@lib/camera-config";
import type { StoredRecordInfo } from "@lib/orchestrator/contracts";

const NAME = new Map<unknown, string>(Object.entries(ROLE));

/** Serial to name, as the controller's bound records tell. */
export const cameraNames = (records: readonly StoredRecordInfo[] = []): Map<string, string> =>
  new Map(records.flatMap(({ bound, cameraSerial, subject }) => bound && cameraSerial && NAME.has(subject) ? [[String(cameraSerial), NAME.get(subject)!]] : []));

/** `Camera 24061503 (R)` and `camera/24061503` as `Right Fovea`; a role in brackets names the camera by itself. */
export const camerasByName = (text: string, names: ReadonlyMap<string, string>): string =>
  text.replace(/\bcamera[ /](\d{6,})(?: \(([LCR])\))?/gi, (whole, serial: string, role?: string) => NAME.get(role) ?? names.get(serial) ?? whole);
