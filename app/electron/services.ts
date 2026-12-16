// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The local utility listener: telemetry and the Agent API, their connection
// descriptors and settings. Agent HTTP starts disabled on every launch; listener and
// Agent changes share one transition queue, so a rebind, an enable or quit never race
// descriptor creation or cleanup.
// spec: docs/spec/application/agent-api.md

import { app, BrowserWindow, clipboard, ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AgentError, type AgentEnableOptions } from "../lib/agent/types";
import { APPS, allEntries, appById } from "@lib/windows";
import { wireDecode, wireEncode } from "@lib/store-codec";
import { DEFAULT_TELEMETRY_CONFIG } from "@lib/telemetry/types";
import { loadTelemetrySettings, planTelemetrySettings } from "@lib/telemetry/settings";
import { AgentInstanceRequests, AgentMainExecution, agentCliStartup, isTrustedAgentURL } from "./agent-integration";
import { broadcast, handleFrom } from "./ipc";
import type { OrchestratorInstances } from "./orchestrator-instances";
import type { StoreMain } from "./store-main";
import { registerTelemetryWindowIpc } from "./telemetry-window-ipc";
import { UtilityHttpServer } from "./utility-http";
import type { WindowManager } from "./window-manager";

export interface ServiceDeps {
  data: string;
  isDev: boolean;
  rendererDist: string;
  devUrl: string | undefined;
  storeMain: StoreMain;
  registry(): OrchestratorInstances;
  manager(): WindowManager;
  webContentsByWindowId: ReadonlyMap<string, WebContents>;
}

function removeFile(file: string, onError: (error: unknown) => void): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") onError(error);
  }
}

/** Exclusive create never follows an existing symlink; private from creation. */
function writeDescriptor(file: string, data: string, connection: unknown): void {
  mkdirSync(data, { recursive: true });
  writeFileSync(file, JSON.stringify(connection), { mode: 0o600, flag: "wx" });
}

export function createServices(deps: ServiceDeps) {
  const { data, storeMain } = deps;
  const instances = () => deps.registry().live().map(i => ({ id: i.id, appId: i.sessionName, phase: i.phase }));
  const agentRequests = new AgentInstanceRequests(id => deps.registry().get(id));
  const agentMainExecution = new AgentMainExecution(() => ({
    app, manager: deps.manager(), instances,
    request: (id: string, operation: Parameters<typeof agentRequests.request>[1]) => agentRequests.request(id, operation),
  }));

  const agentDescriptorPath = path.join(data, "agent-connection.json");
  const removeAgentDescriptor = () => removeFile(agentDescriptorPath, (error) => { throw error; });
  // A descriptor left by an unclean exit is removed before any UI can read it.
  removeAgentDescriptor();

  const utilityServer = new UtilityHttpServer({
    apps: () => APPS.filter(a => !a.dev || deps.isDev),
    instances,
    request: (id, operation) => agentRequests.request(id, operation),
    launch: async id => {
      const meta = appById(id);
      if (!meta || (meta.dev && !deps.isDev)) throw new AgentError("unknown_app", "Unknown app", 404);
      await deps.manager().openApp(id);
      return { appId: id, instances: instances() };
    },
    execute: code => agentMainExecution.execute(code),
  }, path.join(data, "telemetry-pairings.registry"));
  const agentServer = utilityServer.agent;
  agentServer.onStatus(status => {
    if (!status.enabled) { agentRequests.disable(); removeAgentDescriptor(); }
    broadcast("agent:status", status);
  });

  async function enableAgentNow(options: AgentEnableOptions): Promise<ReturnType<typeof agentServer.status>> {
    const status = await agentServer.enable(options);
    try {
      writeDescriptor(agentDescriptorPath, data, agentServer.connection());
    } catch (error) { await disableAgentNow(); throw error; }
    return status;
  }
  async function disableAgentNow(): Promise<ReturnType<typeof agentServer.status>> {
    agentRequests.disable();
    try {
      return await agentServer.disable();
    } finally {
      await agentMainExecution.cleanup();
    }
  }

  let transition: Promise<unknown> = Promise.resolve();
  let closing = false;
  function queueChange<T>(change: () => Promise<T>): Promise<T> {
    const result = transition.then(change, change);
    transition = result.catch(() => {});
    return result;
  }
  function enableAgent(options: AgentEnableOptions) {
    if (closing) throw new Error("FoveaCam is closing.");
    return queueChange(() => enableAgentNow(options));
  }

  function assertAgentSender(event: IpcMainInvokeEvent): void {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || event.senderFrame !== event.sender.mainFrame) throw new Error("Untrusted Agent API sender");
    if (!isTrustedAgentURL(event.sender.getURL(), deps.rendererDist, Object.values(allEntries()), deps.devUrl))
      throw new Error("Untrusted Agent API sender");
  }
  handleFrom("agent:status", event => { assertAgentSender(event); return agentServer.status(); });
  handleFrom("agent:enable", (event, options) => { assertAgentSender(event); return enableAgent(options ?? {}); });
  handleFrom("agent:disable", event => { assertAgentSender(event); return queueChange(disableAgentNow); });
  handleFrom("agent:copy-connection", event => {
    assertAgentSender(event);
    const connection = agentServer.connection();
    if (connection) clipboard.writeText(JSON.stringify(connection, null, 2));
  });
  app.on("will-quit", removeAgentDescriptor);

  const telemetryConfigPath = ["telemetry"];
  let savedTelemetryConfig = DEFAULT_TELEMETRY_CONFIG;
  const telemetryDescriptorPath = path.join(data, "telemetry-connection.json");
  const removeTelemetryDescriptor = () => removeFile(telemetryDescriptorPath, (error) =>
    console.error("[telemetry] cannot remove connection descriptor:", error));
  function refreshTelemetryDescriptor(): void {
    removeTelemetryDescriptor();
    const connection = utilityServer.connection();
    if (!connection) return;
    try {
      writeDescriptor(telemetryDescriptorPath, data, connection);
    } catch (error) {
      console.error("[telemetry] cannot write connection descriptor:", error);
    }
  }
  removeTelemetryDescriptor();
  app.on("will-quit", removeTelemetryDescriptor);

  /** Resolves to Agent options passed on the command line, if any. */
  function start(): Promise<AgentEnableOptions | null> {
    return queueChange(async () => {
      if (closing) return null;
      try {
        const saved = await storeMain.readOnce(telemetryConfigPath, wireEncode(DEFAULT_TELEMETRY_CONFIG));
        savedTelemetryConfig = loadTelemetrySettings(wireDecode(saved));
      } catch (error) {
        console.error("[telemetry] using default settings:", error);
      }
      let config = savedTelemetryConfig;
      let agentOptions: AgentEnableOptions | null = null;
      try {
        const startup = agentCliStartup(process.argv);
        if (startup) {
          // CLI flags override the bind for this launch only; the Agent stays
          // loopback unless separately requested.
          config = { ...config, ...startup.listener };
          agentOptions = startup.agent;
        }
      } catch (error) {
        console.error("[agent] invalid startup options:", error);
      }
      try {
        await utilityServer.start(config);
        refreshTelemetryDescriptor();
        return agentOptions;
      } catch (error) {
        console.error("[telemetry] listener failed to start:", error);
        return null;
      }
    });
  }

  function stop(): Promise<void> {
    closing = true;
    return queueChange(async () => {
      try {
        await disableAgentNow();
      } finally {
        removeTelemetryDescriptor();
        await utilityServer.stop();
      }
    }).catch(error => console.error("[telemetry] listener shutdown failed:", error));
  }

  async function applyTelemetrySettings(patch: unknown) {
    const previous = utilityServer.status().config;
    const next = planTelemetrySettings(savedTelemetryConfig, previous, patch);
    const wasAgentEnabled = agentServer.status().enabled;
    try {
      const status = await utilityServer.configure(next.effective);
      try {
        await storeMain.write(telemetryConfigPath, next.saved);
        savedTelemetryConfig = next.saved;
      } catch (error) {
        await utilityServer.configure(previous).catch(rollbackError => {
          console.error("[telemetry] cannot restore listener settings:", rollbackError);
        });
        throw error;
      }
      return status;
    } finally {
      refreshTelemetryDescriptor();
      if (wasAgentEnabled && !agentServer.status().enabled) await agentMainExecution.cleanup();
    }
  }

  registerTelemetryWindowIpc({
    ipc: ipcMain,
    server: utilityServer,
    monitor: () => {
      const monitor = deps.manager().windows().find(win => win.class === "telemetry");
      return monitor?.windowId ? deps.webContentsByWindowId.get(monitor.windowId) : undefined;
    },
    rendererRoot: deps.rendererDist,
    devUrl: deps.devUrl,
    apply: patch => {
      if (closing) throw new Error("FoveaCam is closing.");
      return queueChange(() => applyTelemetrySettings(patch));
    },
    writeClipboard: text => clipboard.writeText(text),
  });

  return { agentRequests, telemetryStore: utilityServer.store, start, stop, enableAgent };
}
