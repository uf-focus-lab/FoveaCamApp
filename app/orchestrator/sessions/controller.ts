// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Controller session. Wraps the orchestrator-owned serial controller behind the
// `controller` contract. Idle until `connect` is commanded; the title-bar
// `Controller.vue` (a thin client over this session) connects on mount and is
// the sole owner of the serial device.

import { defineSession, type ServerSession } from "../runtime.js";
import {
  Controller,
  activeController,
  setActiveController,
} from "../controller.js";
import { controllerNode } from "../controller-node.js";
import { report, timeSpan } from "../diagnostics.js";
import {
  clearCalibration,
  pingControllerOffset,
  setCalibration,
} from "../time-align.js";
import { currentAppliedLookahead } from "../serial-latency.js";
import { awaitHardwareClear } from "../hardware-gate.js";
import { controller } from "@lib/orchestrator/contracts";

const NEUTRAL = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };
const ZERO_RATE = {
  txBytesPerSec: 0,
  rxBytesPerSec: 0,
  txPacketsPerSec: 0,
  rxPacketsPerSec: 0,
};
const ZERO_PRESSURE = {
  effectiveRateHz: 0,
  ceilingHz: 0,
  governorState: "off" as const,
  outqBytes: 0,
  outqHighWater: 0,
  outqSupported: true,
  txSoftFail: 0,
  ackRttMs: { p50: 0, p95: 0, max: 0, count: 0, baselineP50: 0 },
  appliedLookaheadMs: null,
};
// Serial + per-stream probes — 2 Hz keeps wire cost to a few numbers x <=8
// streams.
const PROBE_INTERVAL_MS = 500;
/** MCU↔host clock re-calibration cadence — the cameras' owner threads
 *  re-latch every 30 s; the controller's offset drifts the same way. */
export const CLOCK_REPING_INTERVAL_MS = 30_000;
/** Per-round deadline: pre-v1.1 firmware REJects the unknown System.Timestamp
 *  property with seq 0 (dropped), so the read would hang to Device teardown
 *  instead of rejecting. */
export const CLOCK_PING_TIMEOUT_MS = 3_000;

/** What the clock sync needs of a controller (the real `Controller`, or a
 *  test fake). */
export interface ClockSyncTarget {
  readTimestamp(): Promise<bigint>;
  setClockOffsetNs(offsetNs: bigint): void;
  noteClockPingMissed(): void;
  readonly clockCalibrated: boolean;
}

/**
 * Keep `c`'s MCU↔host clock offset calibrated: one ping round now
 * (`pingControllerOffset`, raced against `timeoutMs`), then one every
 * `intervalMs`. A landed round installs the offset (`setClockOffsetNs` —
 * atomic for outcomes decoded after it) and the calibration row; a timed-out
 * or failed round counts a miss (`noteClockPingMissed` — two in a row flip
 * `clockCalibrated` false). A round never overlaps the previous one.
 * `onChange` fires whenever `clockCalibrated` flips. Returns the stop
 * function (a round landing after it is discarded).
 */
export function startControllerClockSync(
  c: ClockSyncTarget,
  opts: {
    intervalMs?: number;
    timeoutMs?: number;
    onChange?: (calibrated: boolean) => void;
  } = {},
): () => void {
  const {
    intervalMs = CLOCK_REPING_INTERVAL_MS,
    timeoutMs = CLOCK_PING_TIMEOUT_MS,
    onChange,
  } = opts;
  let stopped = false;
  let inRound = false;
  let reportedMiss = false;
  const miss = (message: string) => {
    c.noteClockPingMissed?.(); // tolerate a partial fake
    // One report per streak of misses — not one every 30 s.
    if (!reportedMiss) report("time-align", message);
    reportedMiss = true;
  };
  const round = async () => {
    if (stopped || inRound) return;
    inRound = true;
    const before = !!c.clockCalibrated;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const cal = await Promise.race([
        pingControllerOffset(() => c.readTimestamp()),
        new Promise<null>((r) => {
          timer = setTimeout(() => r(null), timeoutMs);
        }),
      ]);
      if (stopped) return;
      if (cal) {
        setCalibration("controller", cal);
        // Owner-applied dt: every FIN / push timestamp the controller
        // surfaces from here on carries the fresh offset.
        c.setClockOffsetNs(cal.offsetNs);
        reportedMiss = false;
      } else
        miss(
          before
            ? "controller: clock re-calibration ping timed out"
            : "controller: timestamp ping timed out (pre-v1.1 firmware?) — clock UNCALIBRATED",
        );
    } catch (e) {
      if (stopped) return;
      miss(`controller: clock calibration failed: ${(e as Error).message}`);
    } finally {
      if (timer) clearTimeout(timer);
      inRound = false;
    }
    if (!stopped && !!c.clockCalibrated !== before) onChange?.(!!c.clockCalibrated);
  };
  void round();
  const interval = setInterval(() => void round(), intervalMs);
  return () => {
    stopped = true;
    clearInterval(interval);
  };
}

// Connect, disconnect and link loss change the active device one at a time.
let deviceOps: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = deviceOps.then(fn);
  deviceOps = run.catch(() => {});
  return run;
}
let quiescing = false;

/** Main records the open port so its janitor can disarm it if this process
 *  dies; it stays recorded while the drivers may be on. */
function announcePort(path: string | null): void {
  try {
    process.parentPort?.postMessage({ type: "controller:port", path });
  } catch {
    /* parent may already be gone */
  }
}

/** Process exit: latch the drivers off, disable them and release the device.
 *  True only when the disable was acknowledged (or nothing was armed). */
export async function quiesceController(): Promise<boolean> {
  quiescing = true;
  const disarmed = await controllerNode().quiesce();
  const c = activeController();
  setActiveController(null);
  c?.release();
  return disarmed;
}

export function controllerSession(): ServerSession<typeof controller> {
  return defineSession("controller", controller, (s) => {
    // The active device lives in the shared holder so control-loop sessions
    // actuate the same hardware; this session owns its connect/disconnect.
    const ctrl = () => activeController();

    function publish(): void {
      const c = ctrl();
      s.telemetry({
        connected: !!c?.connected,
        enabled: !!c?.enabled,
        // Fixed at connect (firmware version) — republished here so the
        // renderer can gate the "Recover mirror" button; false when idle.
        canRecoverMems: !!c?.v21Capable,
        // MirrorLink gates its scan on this (activeController()?.clockCalibrated).
        clockCalibrated: !!c?.clockCalibrated,
        dv: c?.dv ?? 0,
        pos: c?.pos ?? NEUTRAL,
      });
    }

    let probeTimer: ReturnType<typeof setInterval> | null = null;
    let stopClockSync: (() => void) | null = null;
    let prevStats: { txBytes: number; rxBytes: number; txPackets: number; rxPackets: number } | null = null;

    function stopProbe(): void {
      if (probeTimer) clearInterval(probeTimer);
      probeTimer = null;
      prevStats = null;
      s.telemetry({
        serialRate: ZERO_RATE,
        serialPressure: ZERO_PRESSURE,
        streams: [],
        // An open trajectory survives a disconnect as `detached` — keep
        // reporting it so the renderer sees why MirrorLink stopped.
        trajectory: controllerNode().trajectorySnapshot(),
      });
    }

    function startProbe(): void {
      stopProbe();
      const dtSec = PROBE_INTERVAL_MS / 1000;
      probeTimer = setInterval(() => {
        const c = ctrl();
        if (!c) {
          stopProbe();
          return;
        }
        const cur = c.stats;
        const serialRate = prevStats
          ? {
              txBytesPerSec: (cur.txBytes - prevStats.txBytes) / dtSec,
              rxBytesPerSec: (cur.rxBytes - prevStats.rxBytes) / dtSec,
              txPacketsPerSec: (cur.txPackets - prevStats.txPackets) / dtSec,
              rxPacketsPerSec: (cur.rxPackets - prevStats.rxPackets) / dtSec,
            }
          : ZERO_RATE;
        prevStats = cur;
        // Serial PRESSURE block: the Device.stats sensors + governor mirror;
        // applied lookahead bridged from the disparity session.
        // Defensive over PARTIAL stats (test fakes / an older core build):
        // a missing pressure block degrades to zeros, never a throw — the
        // probe timer must survive any stats shape (observe, never gate).
        const serialPressure = {
          effectiveRateHz: cur.governor?.effectiveRateHz ?? 0,
          ceilingHz: cur.governor?.ceilingHz ?? 0,
          governorState: cur.governor?.state ?? ("off" as const),
          outqBytes: cur.outqBytes ?? 0,
          outqHighWater: cur.outqHighWater ?? 0,
          outqSupported: cur.outqSupported ?? true,
          txSoftFail: cur.txSoftFail ?? 0,
          ackRttMs: cur.ackRttMs ?? ZERO_PRESSURE.ackRttMs,
          appliedLookaheadMs: currentAppliedLookahead(),
        };
        s.telemetry({
          connected: !!c.connected,
          enabled: !!c.enabled,
          serialRate,
          serialPressure,
          streams: c.streamSnapshot(dtSec),
          trajectory: controllerNode().trajectorySnapshot(),
        });
        // PROBE PING: keep ackRttMs live even when no user traffic flows — the
        // device-loop-saturation proxy. A SYS_TIMESTAMP GET is NOT Actuate, so
        // it coexists with an active stream.
        void c.readTimestamp?.().catch(() => {});
      }, PROBE_INTERVAL_MS);
    }

    /** Disable first, then drop streams, then let go of the device. */
    async function teardown(c: Controller): Promise<void> {
      if (await controllerNode().unbindController()) announcePort(null);
      else report("controller", "Mirror disable on disconnect was not acknowledged");
      setActiveController(null);
      stopClockSync?.();
      stopClockSync = null;
      clearCalibration("controller");
      c.release();
      stopProbe();
      publish();
    }

    return {
      commands: {
        async getInfo() {
          const c = ctrl();
          if (!c) throw new Error("Controller not connected");
          return String(await c.info);
        },
        async connect() {
          // Disposable-orchestrator gate: defer opening the exclusive
          // MEMS serial until main confirms the previous instance released it.
          await awaitHardwareClear();
          return serialized(async () => {
            if (quiescing) throw new Error("The orchestrator is shutting down");
            const stale = ctrl();
            if (stale?.connected) return true;
            if (stale) await teardown(stale);
            s.telemetry({ pending: true });
            try {
              return await timeSpan("controller.connect", async () => {
                const info = await Controller.match({
                  vendorId: s.state.vendorId,
                  productId: s.state.productId,
                });
                if (!info) return false;
                const c = new Controller(info);
                try {
                  await c.ready;
                  if (quiescing) throw new Error("The orchestrator is shutting down");
                } catch (error) {
                  c.release();
                  throw error;
                }
                setActiveController(c);
                announcePort(c.port);
                controllerNode().bindController(c);
                c.onClosed(() =>
                  void serialized(async () => {
                    if (ctrl() !== c) return;
                    await teardown(c);
                    s.fail("Controller disconnected (USB unplugged?)");
                  }),
                );
                publish();
                startProbe();
                // MCU↔host clock calibration via the System.Timestamp ping —
                // now, then every 30 s, each round raced against a 3 s deadline.
                stopClockSync?.();
                stopClockSync = startControllerClockSync(c, {
                  onChange: () => {
                    if (ctrl() === c) publish();
                  },
                });
                return true;
              });
            } finally {
              s.telemetry({ pending: false });
            }
          });
        },
        disconnect() {
          return serialized(async () => {
            const c = ctrl();
            if (c) await teardown(c);
            else publish();
          });
        },
        async enable() {
          await controllerNode().operator(true);
          publish();
        },
        async disable() {
          try {
            await controllerNode().operator(false);
          } finally {
            publish();
          }
        },
        async recoverMems() {
          const c = ctrl();
          if (!c) throw new Error("Controller not connected");
          // Propagates the firmware ACK/REJ to the caller (the renderer
          // surfaces failure in the error tray).
          await c.recoverMems();
        },
        async setBias(v) {
          return (await ctrl()?.setBias(v)) ?? 0;
        },
        async setLPF(v) {
          const c = ctrl();
          if (!c) throw new Error("Controller not connected");
          return c.setLPF(v);
        },
      },
    };
  });
}
