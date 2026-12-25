// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import { APP_CONFIG_PATH, coerceScanLaps, type ScanLaps } from "@lib/config-schema";
import { read, subscribe } from "./store-hub.js";
import { report } from "./diagnostics.js";

/** Calls `apply` with the configured laps mode now and on every change of the
 *  app configuration. */
export function followScanLaps(apply: (laps: ScanLaps) => void): () => void {
  const from = (config: unknown) => apply(coerceScanLaps((config as { scan_laps?: unknown } | undefined)?.scan_laps));
  const unsubscribe = subscribe(APP_CONFIG_PATH, from);
  void read(APP_CONFIG_PATH, {}).then(from, error => report("motion", `Laps setting unread: ${String(error)}`));
  return unsubscribe;
}
