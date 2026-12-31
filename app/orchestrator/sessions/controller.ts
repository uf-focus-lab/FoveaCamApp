// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Controller session: connects the serial controller, binds it to the motion
// node and publishes its state. Idle until `connect`.
// spec: docs/spec/orchestration/controller.md#controller-session

import { postToMain } from "../main-link.js";
import { defineSession, type ServerSession } from "../runtime.js";
import { Controller, activeController, setActiveController } from "../controller.js";
import { motionNode, type MotionNode } from "../motion-node.js";
import { report, timeSpan } from "../diagnostics.js";
import { clearCalibration, setCalibration } from "../time-align.js";
import { awaitHardwareClear, rigAllowed } from "../hardware-gate.js";
import { controller, type MotionStat, type StoredRecordDetail } from "@lib/orchestrator/contracts";
import {
  ControllerStore,
  activeControllerStore,
  setActiveControllerStore,
  type HostCopy,
  type StoreSnapshot,
} from "../controller-store.js";
import { localRecordIds, openRoleSerials, storeHubHostCopy } from "../controller-calibration.js";
import { cameraSerialNumber } from "@lib/controller-calibration";
import type { CameraRole } from "@lib/calibration-codec";
import type { MotionProbe } from "core/Motion";
import { Protocol, type ControllerState } from "core/Controller";
import { scanLimit } from "@lib/scan-limit";
import { usToNs } from "@lib/util/time";

const ZERO_RATE = {
  txBytesPerSec: 0,
  rxBytesPerSec: 0,
  txPacketsPerSec: 0,
  rxPacketsPerSec: 0,
};
const PROBE_INTERVAL_MS = 500;
const FLUSH_TIMEOUT_MS = 3000;

/** The renderer-facing summary of a motion probe. */
export function motionStat(
  probe: MotionProbe,
  owners: Record<"L" | "R", string | null>,
  calibrationId: string,
  extra: { lastPlannerFault?: string | null; tick?: TickMaxima | null } = {},
): MotionStat {
  const lane = (i: 0 | 1, eye: "L" | "R") => {
    const l = probe.lanes[i];
    return { state: l.state, depthUs: l.depthUs, minDepthUs: l.minDepthUs, owner: owners[eye], laps: l.program.kind === "scan" ? l.program.laps : null,
      limit: l.program.timing ? scanLimit(l.program.timing) : null };
  };
  return {
    lanes: [lane(0, "L"), lane(1, "R")],
    clock: {
      residualUs: probe.clock.residualUs,
      errorUs: probe.clock.errorUs,
      driftPpm: probe.clock.driftPpm,
      samples: probe.clock.samples,
    },
    replans: probe.replans,
    underruns: probe.underruns,
    unrecorded: probe.unrecorded,
    faults: probe.faults,
    planningMaxUs: probe.planning.maxUs,
    leadUs: probe.planning.leadUs,
    calibrationId,
    lateRetries: probe.lateRetries,
    plannerFaults: probe.faults,
    lastPlannerFault: probe.clock.settling ? "clockSettling" : extra.lastPlannerFault ?? null,
    controller: {
      maxLoopGapUs: probe.controller.maxLoopGapUs,
      tickJitterUs: probe.controller.tickJitterUs,
      maxLateWriteUs: probe.controller.maxLateWriteUs,
      envelopePeak: [probe.controller.envelopePeak[0] / 1000, probe.controller.envelopePeak[1] / 1000],
      maxTickBusyUs: extra.tick?.maxTickBusyUs ?? null,
      maxTickPlaybackUs: extra.tick?.maxTickPlaybackUs ?? null,
    },
  };
}

export type TickMaxima = { maxTickBusyUs: number; maxTickPlaybackUs: number };

/** Tick maxima over the controller states since the last `take`. */
export class TickMaximaFold {
  private value: TickMaxima | null = null;
  add(state: Pick<ControllerState, "maxTickBusyUs" | "maxTickPlaybackUs">): void {
    this.value = {
      maxTickBusyUs: Math.max(this.value?.maxTickBusyUs ?? 0, state.maxTickBusyUs),
      maxTickPlaybackUs: Math.max(this.value?.maxTickPlaybackUs ?? 0, state.maxTickPlaybackUs),
    };
  }
  take(): TickMaxima | null {
    const out = this.value;
    this.value = null;
    return out;
  }
}

/** The motion thread's controller clock model as a profiler clock row. */
function publishClock(probe: MotionProbe): void {
  const { clock } = probe;
  if (clock.samples === 0) return;
  setCalibration("controller", {
    offsetNs: clock.refHostNs - BigInt(Math.round(clock.refControllerUs)) * 1000n,
    jitterNs: usToNs(clock.residualUs),
    samples: clock.samples,
    method: "stream",
    atNs: clock.refHostNs,
    driftPpm: clock.driftPpm,
  });
}

// Connect, disconnect and link loss change the active device one at a time.
let deviceOps: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = deviceOps.then(fn);
  deviceOps = run.catch(() => {});
  return run;
}
let quiescing = false;

/** Writes the store's deferred records, bounded; true when none are left. */
async function flushDeferred(store: ControllerStore): Promise<boolean> {
  if (!store.pending) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      store.flush(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no reply within ${FLUSH_TIMEOUT_MS} ms`)), FLUSH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    report("controller", `Deferred calibration write failed: ${String((error as Error)?.message ?? error)}`, "warning");
  } finally {
    clearTimeout(timer);
  }
  return !store.pending;
}

/** Main records the open port so its janitor can disarm it if this process
 *  dies; it stays recorded while the drivers may be on. */
function announcePort(path: string | null): void {
  try {
    postToMain({ type: "controller:port", path });
  } catch {
    /* parent may already be gone */
  }
}

/** Process exit: latch the drivers off, disable them, close the motion stream
 *  and the device. True only when the disable was acknowledged (or nothing was
 *  armed). */
export async function quiesceController(node: MotionNode = motionNode()): Promise<boolean> {
  quiescing = true;
  const disarmed = await node.quiesce();
  const store = activeControllerStore();
  if (disarmed && store && !(await flushDeferred(store)))
    report("controller", `${store.pending} calibration record(s) were not written to the controller`, "warning");
  const c = activeController();
  setActiveController(null);
  c?.close();
  return disarmed;
}

/** What the session reads besides the controller, injectable for tests. */
export type ControllerSessionDeps = {
  hostCopy: HostCopy;
  roles(): Promise<Record<CameraRole, number | null>>;
  localIds(): Promise<Set<string>>;
};

const DEFAULT_DEPS: ControllerSessionDeps = {
  hostCopy: storeHubHostCopy,
  roles: () => openRoleSerials(),
  localIds: localRecordIds,
};

/** Keeps what a controller is for Welcome, which opens none; one write for each new state. */
export function lastSeenKeeper(hostCopy: Pick<HostCopy, "saveLastSeen">, now: () => Date = () => new Date()) {
  let kept = "";
  return async (controller: string, firmware: string, { revision, validity }: Pick<StoreSnapshot, "revision" | "validity">): Promise<void> => {
    const state = JSON.stringify([controller, firmware, revision, validity]);
    if (validity.state === "unknown" || state === kept) return;
    kept = state;
    await hostCopy.saveLastSeen(controller, { at: now().toISOString(), firmware, revision, calibration: validity });
  };
}

const firmwareText = (c: Controller | null): string => (c?.firmware ? `${c.firmware.major}.${c.firmware.minor}.${c.firmware.patch}` : "");

/** The renderer-facing view of a store snapshot. */
export function storeTelemetry(snap: StoreSnapshot | null, local: ReadonlySet<string> = new Set()) {
  if (!snap) return { calibration: { state: "unknown" as const, role: null, reason: null }, binding: null, store: null };
  return {
    calibration: snap.validity,
    binding: snap.binding,
    store: {
      revision: snap.revision,
      digest: snap.digest,
      safeMode: snap.safeMode,
      storeIgnored: snap.storeIgnored,
      pending: snap.pending,
      records: snap.records.map(({ decoded: _decoded, ...r }) => ({ ...r, local: local.has(r.id) })),
    },
  };
}

export function controllerSession(
  node: () => MotionNode = motionNode,
  deps: ControllerSessionDeps = DEFAULT_DEPS,
): ServerSession<typeof controller> {
  return defineSession("controller", controller, (s) => {
    const ctrl = () => activeController();
    s.telemetry({ differentialVolts: Protocol.Limits.DIFFERENTIAL_VOLTS });
    let store: ControllerStore | null = null;
    let local: Set<string> = new Set();

    const keepLastSeen = lastSeenKeeper(deps.hostCopy);

    function publishStore(): void {
      const snap = store?.snapshot() ?? null;
      s.telemetry(storeTelemetry(snap, local));
      if (store && snap) void keepLastSeen(store.key, firmwareText(ctrl()), snap).catch(error =>
        report("controller", `Last state not kept: ${String((error as Error)?.message ?? error)}`, "warning"));
    }

    async function openStore(c: Controller): Promise<void> {
      const opened = new ControllerStore(c, { hostCopy: deps.hostCopy });
      store = opened;
      setActiveControllerStore(opened);
      opened.onChange(publishStore);
      c.onDisabled(() => void flushDeferred(opened));
      await opened.resume().catch(error => report("controller", `Waiting calibration records not read: ${String((error as Error)?.message ?? error)}`, "warning"));
      await refreshStore(opened);
      await flushDeferred(opened);
    }

    async function refreshStore(target: ControllerStore): Promise<void> {
      try {
        local = await deps.localIds().catch(() => local);
        await target.sync(true);
        await target.bind(await deps.roles());
      } catch (error) {
        report("controller", `Controller calibration store: ${String((error as Error)?.message ?? error)}`, "warning");
      } finally {
        if (store === target) publishStore();
      }
    }

    function requireStore(): ControllerStore {
      if (!store) throw new Error("Controller not connected");
      return store;
    }

    function status() {
      const c = ctrl();
      const state = c?.state, missed = node().missedProfile;
      const grant = c?.grant ?? { profile: "baseline" as const, grant: "notRequested" as const };
      return {
        connected: !!c?.connected,
        enabled: !!c?.enabled,
        enabling: node().enabling,
        disarm: state?.disarm ?? "none",
        safeMode: !!state?.safeMode,
        firmware: firmwareText(c),
        bias: c?.bias ?? 0,
        grant,
        missedProfile: missed === grant.profile ? null : missed,
        differentialVolts: Protocol.Limits.DIFFERENTIAL_VOLTS,
      };
    }

    function publish(): void {
      s.telemetry(status());
    }

    let probeTimer: ReturnType<typeof setInterval> | null = null;
    const ticks = new TickMaximaFold();
    let stopTicks: (() => void) | null = null;
    let prevStats: { txBytes: number; rxBytes: number; txPackets: number; rxPackets: number } | null = null;

    function stopProbe(): void {
      if (probeTimer) clearInterval(probeTimer);
      probeTimer = null;
      stopTicks?.();
      stopTicks = null;
      ticks.take();
      prevStats = null;
      s.telemetry({ serialRate: ZERO_RATE, motion: null });
    }

    function startProbe(): void {
      stopProbe();
      stopTicks = ctrl()?.onState(state => ticks.add(state)) ?? null;
      const dtSec = PROBE_INTERVAL_MS / 1000;
      probeTimer = setInterval(() => {
        const c = ctrl();
        if (!c) return stopProbe();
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
        const probe = node().probe();
        if (probe) publishClock(probe);
        s.telemetry({
          serialRate,
          serialPressure: {
            outqBytes: cur.outqBytes,
            outqHighWater: cur.outqHighWater,
            outqSupported: cur.outqSupported,
            txSoftFail: cur.txSoftFail,
            txQueuedBytes: cur.txQueuedBytes,
            rxCorrupted: cur.rxCorrupted,
            stalePushes: cur.stalePushes,
            ackRttMs: cur.ackRttMs,
          },
          motion: probe
            ? motionStat(probe, node().owners(), node().calibrationId, {
                lastPlannerFault: node().lastPlannerFault,
                tick: ticks.take(),
              })
            : null,
          ...status(),
        });
      }, PROBE_INTERVAL_MS);
      probeTimer.unref?.();
    }

    /** Disable first, then close the motion stream, then the device. */
    async function teardown(c: Controller): Promise<void> {
      const off = await node().unbindController();
      if (off) announcePort(null);
      else report("controller", "Mirror disable on disconnect was not acknowledged");
      if (store && off && c.connected) await flushDeferred(store);
      setActiveController(null);
      setActiveControllerStore(null);
      store = null;
      clearCalibration("controller");
      c.close();
      stopProbe();
      publish();
      publishStore();
    }

    return {
      moves: ["enable"],
      expose: (_state, { connected }) => ({ enable: connected ? null : "no controller is connected", disable: null }),
      commands: {
        async connect() {
          if (!rigAllowed()) return false;
          // Do not open the exclusive serial port before main confirms the
          // previous instance released it.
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
                  c.close();
                  throw error;
                }
                setActiveController(c);
                announcePort(c.port);
                node().bindController(c);
                node().onEnabling(publish);
                c.onDisarmed(reason => {
                  report("controller", `Mirror output disarmed by the controller (${reason})`);
                  publish();
                  void node().disarmed(c).catch(error =>
                    report("controller", `Mirror safety stop: ${String(error)}`),
                  );
                });
                c.onGrant(() => publish());
                c.onClosed(reason =>
                  void serialized(async () => {
                    if (ctrl() !== c) return;
                    await teardown(c);
                    s.fail(`Controller disconnected: ${reason}`);
                  }),
                );
                publish();
                startProbe();
                await openStore(c);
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
          await node().operator(true);
          publish();
        },
        async disable() {
          try {
            await node().operator(false);
          } finally {
            publish();
          }
        },
        async setBias(volts) {
          const c = ctrl();
          if (!c) throw new Error("Controller not connected");
          const applied = await c.setBias(volts);
          publish();
          return applied;
        },
        async refreshStore() {
          await refreshStore(requireStore());
        },
        async readRecord(id): Promise<StoredRecordDetail | null> {
          const snap = requireStore().snapshot();
          const r = snap.records.find(r => r.id === id);
          if (!r) return null;
          const { decoded, ...info } = r;
          return { ...info, local: local.has(r.id), payload: (decoded?.payload as Record<string, unknown> | undefined) ?? null };
        },
        async reassignCamera({ role, serial }) {
          await requireStore().reassign(role, cameraSerialNumber(serial));
        },
        async restoreStore() {
          await requireStore().restore();
        },
        async formatStore() {
          await requireStore().format();
        },
      },
    };
  });
}
