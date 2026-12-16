// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Hardware safety owned by MAIN: the one-shot janitor forked on any non-clean instance
// death, and the detached watchdog that disarms the rig if main itself dies.
//
//   OS
//   ├─ main (Electron)            spawns ↓ once, detached, at startup
//   │   ├─ orchestrator  (utilityProcess.fork — dies WITH main, no quiesce)
//   │   └─ janitor       (utilityProcess.fork — one-shot, on orch death)
//   └─ watchdog (detached, ELECTRON_RUN_AS_NODE — OUTLIVES main)
//
// spec: docs/spec/application/windows.md#quiescence

import { dialog, utilityProcess } from "electron";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pidAlive, readState, unreleasedMarkerPath } from "../orchestrator/janitor.js";
import { JANITOR_TIMEOUT_MS } from "./orchestrator-instances";

export interface HardwareSafetyDeps {
  dir: string;
  data: string;
  serialPaths(): string[];
  livePids(): number[];
  /** During shutdown the shutdown itself reports once, before main exits. */
  shuttingDown(): boolean;
}

export function createHardwareSafety({ dir, data, serialPaths, livePids, shuttingDown }: HardwareSafetyDeps) {
  // One janitor run covers everything the dead orchestrator armed, so concurrent
  // triggers share it. Resolves true only on a confirmed disarm (exit 0 in time).
  let janitorRun: Promise<boolean> | null = null;
  function ensureJanitor(reason: string): Promise<boolean> {
    janitorRun ??= runJanitor(reason).then((ok) => {
      janitorRun = null;
      if (!ok) reportUnreleasedHardware(reason);
      return ok;
    });
    return janitorRun;
  }
  function runJanitor(reason: string): Promise<boolean> {
    console.warn(`[janitor] launching (${reason})`);
    return new Promise((resolve) => {
      const proc = utilityProcess.fork(path.join(dir, "janitor.js"), [], {
        stdio: "inherit",
        env: {
          ...process.env,
          FOVEA_DATA_PATH: data,
          FOVEA_JANITOR_MODE: "sweep",
          FOVEA_JANITOR_SERIAL: JSON.stringify(serialPaths()),
        },
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        console.error("[janitor] timed out — killing");
        timedOut = true;
        proc.kill();
      }, JANITOR_TIMEOUT_MS);
      proc.on("exit", (code) => {
        clearTimeout(timer);
        resolve(!timedOut && code === 0);
      });
    });
  }

  function reportUnreleasedHardware(reason: string): void {
    console.error(`[janitor] hardware may still be armed (${reason})`);
    if (!shuttingDown()) void showUnreleasedHardware(reason);
  }

  async function showUnreleasedHardware(reason: string): Promise<void> {
    await dialog.showMessageBox({
      type: "error",
      title: "Hardware not disarmed",
      message: "The mirrors or cameras may still be armed.",
      detail: `Automatic disarm failed after: ${reason}. Switch the MEMS driver off before handling the rig.`,
    });
  }

  /** A watchdog that could not disarm after main died left a marker. */
  function reportPreviousUnreleasedHardware(): void {
    const marker = unreleasedMarkerPath(data);
    if (!existsSync(marker)) return;
    try {
      unlinkSync(marker);
    } catch {
      /* shown once regardless */
    }
    void showUnreleasedHardware("the previous session ended unexpectedly");
  }

  const watchdogStatePath = path.join(data, `watchdog-${process.pid}.json`);
  let watchdogSpawned = false;
  let watchdogPid: number | undefined;

  /** Atomically (temp + rename) rewrite this main's watchdog state: the live
   *  instance pids and the controller ports in use, so a poll never reads a torn
   *  file. */
  function writeWatchdogState(): void {
    if (!watchdogSpawned) return;
    const tmp = `${watchdogStatePath}.tmp`;
    try {
      writeFileSync(
        tmp,
        JSON.stringify({
          mainPid: process.pid,
          watchdogPid,
          orchestratorPids: livePids(),
          serialPaths: serialPaths(),
        }),
      );
      renameSync(tmp, watchdogStatePath);
    } catch (e) {
      console.error("[watchdog] state write failed:", e);
    }
  }

  /** Spawn the detached watchdog ONCE, at startup. */
  function spawnWatchdog(): void {
    if (watchdogSpawned) return;
    watchdogSpawned = true;
    writeWatchdogState();
    try {
      const wd = spawn(process.execPath, [path.join(dir, "janitor.js")], {
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          // Run the Electron binary as plain Node (no window/dock) so the
          // watchdog survives main and can still load the native `core` addon.
          ELECTRON_RUN_AS_NODE: "1",
          FOVEA_JANITOR_MODE: "watchdog",
          FOVEA_WATCHDOG_STATE: watchdogStatePath,
          FOVEA_MAIN_PID: String(process.pid),
          FOVEA_DATA_PATH: data,
        },
      });
      wd.unref();
      watchdogPid = wd.pid;
      writeWatchdogState();
    } catch (e) {
      console.error("[watchdog] spawn failed:", e);
      watchdogSpawned = false;
    }
  }

  /** Clean-shutdown stand-down: delete this instance's state file so the watchdog
   *  exits quietly instead of quiescing. Synchronous — must complete before main
   *  exits. */
  function standDownWatchdog(): void {
    try {
      unlinkSync(watchdogStatePath);
    } catch {
      /* already gone (or never created) */
    }
  }

  /** Remove state files left by a dead main whose watchdog is also gone — a live
   *  watchdog may still be about to read its file. */
  function sweepStaleWatchdogState(): void {
    try {
      for (const f of readdirSync(data)) {
        const m = /^watchdog-(\d+)\.json$/.exec(f);
        if (!m) continue;
        const pid = Number(m[1]);
        if (pid === process.pid || pidAlive(pid)) continue;
        const file = path.join(data, f);
        const read = readState(file);
        const guard = read.kind === "present" ? read.state.watchdogPid : undefined;
        if (guard !== undefined && pidAlive(guard)) continue;
        unlinkSync(file);
      }
    } catch {
      /* best-effort */
    }
  }

  return {
    ensureJanitor,
    showUnreleasedHardware,
    reportPreviousUnreleasedHardware,
    writeWatchdogState,
    spawnWatchdog,
    standDownWatchdog,
    sweepStaleWatchdogState,
  };
}
