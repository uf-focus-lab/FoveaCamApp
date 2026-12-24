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
