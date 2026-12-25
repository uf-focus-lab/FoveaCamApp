// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import type { InstanceToMain } from "@lib/orchestrator/instance-messages";

/** Does nothing without a parent (unit tests); throws on a value that cannot be cloned. */
export function postToMain(message: InstanceToMain): void {
  process.parentPort?.postMessage(message);
}
