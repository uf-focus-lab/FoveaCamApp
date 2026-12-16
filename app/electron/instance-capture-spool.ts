// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type ExitSource = { once(event: "exit", listener: (code: number) => void): unknown };

/** Main owns this directory. It can reclaim the files even when the utility
 * process crashes or is reaped before its asynchronous session drains finish. */
export function createInstanceCaptureSpool(
  onCleanupError: (error: unknown) => void,
  temporaryDirectory = tmpdir(),
) {
  const path = mkdtempSync(join(temporaryDirectory, "foveacam-capture-"));
  function dispose(): void {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 15 });
    } catch (error) {
      onCleanupError(error);
    }
  }
  return {
    path,
    dispose,
    watchExit(proc: ExitSource, onExit: (code: number) => void): void {
      proc.once("exit", code => {
        // Classify the exit and release the hardware gate before filesystem
        // cleanup. Keep cleanup in this turn so a parent quit cannot skip it.
        try { onExit(code); }
        finally { dispose(); }
      });
    },
  };
}
