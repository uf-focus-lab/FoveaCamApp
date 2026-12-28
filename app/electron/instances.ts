// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Orchestrator instances as MAIN wires them: fork, stdio ring and crash diagnostics,
// the instance registry, the switch drain, the renderer↔instance port broker, and the
// enumerate-only camera probe. The registry itself (orchestrator-instances.ts) is
// Electron-free and unit-tested.
// spec: docs/spec/application/windows.md#instances

import { MessageChannelMain, utilityProcess, type WebContents } from "electron";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CameraIdentities, CameraIdentitiesMessage, InstanceToMain, MainToInstance, WindowCaller } from "@lib/orchestrator/instance-messages";
import type { ProbeCamera } from "@lib/orchestrator/probe";
import { isStoreClientMessage } from "@lib/store-client";
import type { AgentInstanceRequests } from "./agent-integration";
import type { ConnectorHub } from "./connector-hub";
import { enrichDownReport } from "./crash-report";
import type { createHardwareSafety } from "./hardware-safety";
import { createInstanceCaptureSpool } from "./instance-capture-spool";
import { broadcast, onFrom, pushTo } from "./ipc";
import { InstanceExitHistory } from "./instance-exits";
import { LogRing, type TeeFn } from "./log-ring";
import type { OrchestratorDownReport } from "./orchestrator-exit";
import { OrchestratorInstances, type InstanceProc, type InstanceView } from "./orchestrator-instances";
import type { StoreMain } from "./store-main";

type DrainOutcome = { status: "ok"; disarmed: boolean } | { status: "refused"; reason?: string } | { status: "timeout" };

/** A window as main made it, by the id of its page. */
export type KnownWindow = { windowId: string; caller: WindowCaller };

export interface InstanceDeps {
  dir: string;
  data: string;
  crashDumpsDir: string;
  crashLogsDir: string;
  storeMain: StoreMain;
  agentRequests: AgentInstanceRequests;
  connector: ConnectorHub;
  hardware: ReturnType<typeof createHardwareSafety>;
  windowBySender: ReadonlyMap<number, KnownWindow>;
  webContentsByWindowId: ReadonlyMap<string, WebContents>;
  openViewer(file: string): void;
}

export function createInstances(deps: InstanceDeps) {
  const { dir, data, storeMain, hardware, agentRequests } = deps;
  let drainSeq = 0;
  // Keyed by instance then request, so a dying instance's pending drains settle
  // without touching another instance's.
  const instanceDrains = new Map<string, Map<number, (r: DrainOutcome) => void>>();
  // A profiler that connects after its bound instance died still gets the frozen banner.
  const lastDownReports = new Map<string, OrchestratorDownReport>();
  // The orchestrator's stdout/stderr tail and fork time, for crash diagnostics.
  const instanceLogs = new Map<string, { ring: LogRing; spawnTs: number }>();
  const instanceProcs = new Map<string, Electron.UtilityProcess>();
  const exits = new InstanceExitHistory(path.join(deps.crashLogsDir, "instance-exits.json"));

  /** The newest minidump at or after the fork; instances share the folder, so
   *  "newer than this fork" is the best attribution. */
  function findRecentDump(sinceMs: number): string | undefined {
    try {
      const entries = readdirSync(deps.crashDumpsDir, { recursive: true, withFileTypes: true });
      let best: { path: string; mtime: number } | undefined;
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith(".dmp")) continue;
        const full = path.join(e.parentPath, e.name);
        let mtime: number;
        try {
          mtime = statSync(full).mtimeMs;
        } catch {
          continue;
        }
        // Fork time and file mtime come from different clocks.
        if (mtime >= sinceMs - 1000 && (!best || mtime > best.mtime)) best = { path: full, mtime };
      }
      return best?.path;
    } catch {
      return undefined;
    }
  }

  function writeCrashLog(id: string, text: string): string | undefined {
    try {
      mkdirSync(deps.crashLogsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = path.join(deps.crashLogsDir, `${id}-${stamp}.log`);
      writeFileSync(file, text, "utf8");
      console.warn(`[crash] ${id}: log written → ${file}`);
      return file;
    } catch (e) {
      console.warn(`[crash] failed to write crash log for ${id}:`, e);
      return undefined;
    }
  }

  /** What the connected cameras said they are, for the next process that lists them. */
  let cameraIdentities: CameraIdentities = {};

  /** Fork and wire one orchestrator instance (the registry's `fork`). */
  function forkInstance(id: string, app: string): InstanceProc {
    const entry = path.join(dir, "orchestrator.js");
    const forkTs = Date.now();
    const spool = createInstanceCaptureSpool(error =>
      console.error(`Orchestrator ${id} capture spool cleanup failed:`, error));
    const proc = (() => {
      try {
        // Only the orchestrator gets piped stdio: its ring feeds the crash report.
        return utilityProcess.fork(entry, [], {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            FOVEA_DATA_PATH: data,
            FOVEA_CHECKER_SPOOL: spool.path,
            FOVEA_FORK_TS: String(forkTs),
            FOVEA_INSTANCE_ID: id,
            FOVEA_APP: app,
            FOVEA_CAMERA_IDENTITIES: JSON.stringify(cameraIdentities),
          },
        });
      } catch (error) {
        spool.dispose();
        throw error;
      }
    })();
    // Tee each raw chunk to the terminal first, so it sees exactly the child's bytes.
    const ring = new LogRing();
    instanceLogs.set(id, { ring, spawnTs: forkTs });
    const teeOut: TeeFn = (c) => process.stdout.write(c);
    const teeErr: TeeFn = (c) => process.stderr.write(c);
    proc.stdout?.on("data", (c: Buffer) => ring.push(c, teeOut));
    proc.stderr?.on("data", (c: Buffer) => ring.push(c, teeErr));
    proc.on("spawn", () => hardware.writeWatchdogState());
    const send = (message: MainToInstance, transfer?: unknown[]) =>
      proc.postMessage(message, transfer as Electron.MessagePortMain[] | undefined);
    const store = storeMain.attachProcess((m) => send(m));
    const connector = deps.connector.attachApp(message => send(message));
    proc.on("message", (message: InstanceToMain) => {
      switch (message.type) {
        case "quiesced":
          return registry.onAck(id);
        case "opening":
          return registry.onOpening(id, message);
        case "finalizing":
          return registry.onFinalizing(id);
        case "teardown":
          return exits.report(id, message.event);
        case "controller:port":
          registry.setSerialPath(id, message.path);
          if (message.path === null) hardware.mirrorsConfirmed();
          return hardware.writeWatchdogState();
        case "camera:identities":
          cameraIdentities = message.identities;
          return;
        case "recording:finished":
          return deps.openViewer(message.path);
        case "window:drain-result": {
          const map = instanceDrains.get(id);
          map?.get(message.id)?.(message.ok ? { status: "ok", disarmed: message.disarmed } : { status: "refused", reason: message.reason });
          map?.delete(message.id);
          return;
        }
        case "agent:result":
          return agentRequests.receive(id, message);
        case "connector":
          return void connector.receive(message);
        case "store:req":
        case "store:subscribe":
          return store.handleMessage(message);
        default:
          message satisfies never;
      }
    });
    spool.watchExit(proc, (code) => {
      console.warn(`Orchestrator instance ${id} exited:`, code);
      instanceProcs.delete(id);
      connector.dispose();
      store.detach();
      agentRequests.rejectInstance(id);
      // `notifyDown` runs inside onExit and reads the ring: drop it only after.
      registry.onExit(id, code ?? null);
      instanceLogs.delete(id);
      // A dead instance has nothing left to drain; its ack said what became of the mirrors.
      const map = instanceDrains.get(id);
      if (map) {
        for (const resolve of map.values()) resolve({ status: "ok", disarmed: !!registry.get(id)?.quiesced });
        instanceDrains.delete(id);
      }
    });
    instanceProcs.set(id, proc);
    return {
      postMessage: send,
      get pid() {
        return proc.pid;
      },
    };
  }

  function forceKillInstance(id: string): void {
    const pid = instanceProcs.get(id)?.pid;
    if (pid === undefined) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }

  // The probe feeds Welcome's camera list. It opens a camera only once after it is
  // plugged in, and pauses while a hardware instance is alive, so it never contends
  // with an app's exclusive acquisition. Restarted if it dies; killed at quit.
  let probe: Electron.UtilityProcess | null = null;
  let probeQuitting = false;
  let probedCameras: ProbeCamera[] | null = null;
  function spawnProbe(): void {
    if (probe || probeQuitting) return;
    const probeProc = utilityProcess.fork(path.join(dir, "probe.js"), [], {
      stdio: "inherit",
      env: { ...process.env, FOVEA_DATA_PATH: data, FOVEA_CAMERA_IDENTITIES: JSON.stringify(cameraIdentities) },
    });
    probe = probeProc;
    const probeStore = storeMain.attachProcess((m) => probeProc.postMessage(m));
    probeProc.on("message", (data: unknown) => {
      if (isStoreClientMessage(data)) return probeStore.handleMessage(data);
      const msg = data as { type?: "probe:cameras"; cameras?: ProbeCamera[] } | CameraIdentitiesMessage;
      if (msg?.type === "camera:identities") cameraIdentities = msg.identities;
      else if (msg?.type === "probe:cameras") broadcast("probe:cameras", probedCameras = msg.cameras ?? []);
    });
    probeProc.on("exit", (code) => {
      probe = null;
      probeStore.detach();
      if (probeQuitting) return;
      console.warn("[probe] exited unexpectedly — restarting:", code);
      setTimeout(spawnProbe, 500);
    });
    if (registry.hardwareAlive()) probeProc.postMessage({ type: "probe:pause" });
  }
  function killProbe(): void {
    probeQuitting = true;
    probe?.kill();
    probe = null;
  }

  const registry: OrchestratorInstances = new OrchestratorInstances({
    fork: forkInstance,
    sendHardwareClear: (inst) => inst.proc.postMessage({ type: "hardware-clear" }),
    sendShutdown: (inst) => {
      exits.requested(inst.id);
      inst.proc.postMessage({ type: "shutdown" });
    },
    recordExit: (inst, facts) => exits.ended(inst.id, inst.sessionName, facts),
    recordSweep: (inst, ok) => exits.swept(inst.id, ok),
    kill: (inst) => instanceProcs.get(inst.id)?.kill(),
    forceKill: (inst) => forceKillInstance(inst.id),
    // The deduped janitor disarms all hardware in a fresh process, whichever instance died.
    runJanitor: (inst, reason) => hardware.ensureJanitor(`${inst.id}: ${reason}`),
    sweeping: hardware.sweeping,
    notifyDown: (inst, rawReport) => {
      // Enriched before it is remembered, so the live banner and a late profiler match.
      const report = enrichDownReport(rawReport, instanceLogs.get(inst.id), {
        writeLog: (text) => writeCrashLog(inst.id, text),
        findDump: findRecentDump,
      });
      lastDownReports.set(inst.id, report);
      // Only the dying instance's windows: owned, attached and brokered.
      for (const windowId of registry.downTargets(inst.id)) {
        const wc = deps.webContentsByWindowId.get(windowId);
        if (wc && !wc.isDestroyed()) pushTo(wc, "orchestrator:down", report);
      }
    },
    onHardwareAliveChange: (alive) => {
      probe?.postMessage({ type: alive ? "probe:pause" : "probe:resume" });
      broadcast("app-session:active", alive);
    },
    onLivePidsChange: () => hardware.writeWatchdogState(),
  });

  /** `refused` = a session is mid-capture and nothing was drained; `timeout` =
   *  the sessions may already be disposed. */
  function drainInstance(inst: InstanceView): Promise<DrainOutcome> {
    const seq = ++drainSeq;
    let map = instanceDrains.get(inst.id);
    if (!map) instanceDrains.set(inst.id, (map = new Map()));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        map!.delete(seq);
        resolve({ status: "timeout" });
      }, 10_000);
      map!.set(seq, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      inst.proc.postMessage({ type: "window:drain", id: seq });
    });
  }

  /** The switch drain: only a refusal keeps the current app. A timed-out drain
   *  may have disposed its sessions, so it is torn down like a success. The new
   *  instance waits for this one to be dead, and swept by the janitor unless its
   *  teardown acknowledges the mirrors off. One that is already ending (its window was
   *  closed) is not asked: it may still be finishing its files, and the new one waits for it. */
  async function drainSessions(): Promise<{ ok: boolean; reason?: string }> {
    const cur = registry.currentHardware();
    if (!cur || cur.phase === "draining") return { ok: true };
    const result = await drainInstance(cur);
    if (result.status === "refused") return { ok: false, reason: result.reason };
    if (result.status === "ok" && !result.disarmed) console.error(`[main] ${cur.id} drained without its mirrors confirmed off`);
    registry.teardown(cur.id);
    return { ok: true };
  }

  // A window bound to an instance (its app, or a profiler) reaches only that
  // instance; if it is dead it gets the down report and no port. Unbound windows
  // (projection, debug) reach the current app instance; Welcome never connects.
  onFrom("orchestrator:connect", (event) => {
    const known = deps.windowBySender.get(event.sender.id);
    const windowId = known?.windowId ?? null;
    const bound = windowId ? registry.boundInstance(windowId) : null;
    let target: InstanceProc | null;
    if (bound) {
      if (bound.phase === "dead") {
        pushTo(event.sender, "orchestrator:down", lastDownReports.get(bound.id) ?? { reason: "killed", code: null });
        return;
      }
      target = bound.proc;
    } else {
      target = registry.connectTarget(windowId);
    }
    if (!target) return;
    const { port1, port2 } = new MessageChannelMain();
    // The page gets the first port; the second, with the ring grants, ends in its preload.
    const rings = new MessageChannelMain();
    target.postMessage({ type: "channel:connect", windowId, caller: known?.caller ?? null }, [port1, rings.port1]);
    event.sender.postMessage("orchestrator:port", null, [port2, rings.port2]);
  });

  return { registry, exits: () => exits.snapshot(), drainSessions, spawnProbe, killProbe, probedCameras: () => probedCameras };
}
