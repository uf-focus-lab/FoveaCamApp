// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { ConnectorError, connectorError } from "../lib/connector/types.js";

const POLL_MS = 20;

/** Poll until `check` holds. Rejects with what `check` throws, the abort reason, or `timeout`. */
export async function until(
  check: () => boolean,
  { timeoutMs, waitingFor, signal }: { timeoutMs: number; waitingFor: string; signal?: AbortSignal },
): Promise<void> {
  for (let waited = 0; ; waited += POLL_MS) {
    if (signal?.aborted) throw connectorError(signal.reason);
    if (check()) return;
    if (waited >= timeoutMs) throw new ConnectorError("timeout", `No ${waitingFor} within ${timeoutMs} ms.`);
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

/** Writes to a camera whose stream or last handle just ended: the device may stay locked a moment longer. */
export async function whileLocked(write: () => void): Promise<void> {
  for (const end = Date.now() + 3000; ; await new Promise((r) => setTimeout(r, 250)))
    try {
      return write();
    } catch (error) {
      if (Date.now() >= end) throw error;
    }
}
