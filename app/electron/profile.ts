// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Which profile directory this process uses, and whether it may use the rig.
// spec: docs/spec/application/windows.md#config-store

import path from "node:path";

export interface Profile {
  /** Null: Electron's own `userData`. */
  redirected: string | null;
  /** The single-instance lock is per profile, so a second profile must not
   *  reach the rig the first one may be driving. */
  rig: boolean;
}

export function profileOf(env: Record<string, string | undefined>, packaged: boolean): Profile {
  const dev = !packaged && Boolean(env.VITE_DEV_SERVER_URL);
  if (!dev || !env.FOVEA_DATA_PATH) return { redirected: null, rig: true };
  return { redirected: path.resolve(env.FOVEA_DATA_PATH), rig: env.FOVEA_DATA_PATH_RIG === "1" };
}
