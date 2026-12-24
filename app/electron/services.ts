// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The one local listener: the connector, the Agent API and telemetry, their connection
// descriptors and settings. Trusted execution starts disabled on every launch; listener
// and Agent changes share one transition queue, so a rebind, an enable or quit never race
// descriptor creation or cleanup.
// spec: docs/spec/orchestration/connector.md, docs/spec/orchestration/agent-api.md

import { app, BrowserWindow, clipboard, dialog, ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { watchLog } from "../lib/connector/log";
import { DEFAULT_CONNECTOR_CONFIG, type ConnectorConfig } from "../lib/connector/types";
import { validateConnectorConfig } from "../lib/connector/validation";
import { AgentError, type AgentEnableOptions } from "../lib/agent/types";
import { APPS, allEntries, appById } from "@lib/windows";
import { wireDecode, wireEncode } from "@lib/store-codec";
import { DEFAULT_TELEMETRY_CONFIG } from "@lib/telemetry/types";
import { loadTelemetrySettings, planTelemetrySettings, type TelemetrySettingsPatch } from "@lib/telemetry/settings";
import { AgentInstanceRequests, AgentMainExecution, agentCliStartup, isTrustedAgentURL } from "./agent-integration";
import { AGENT_NAME, USER_NAME } from "./connector-hub";
import { broadcast, handleFrom, pushTo } from "./ipc";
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
    invoke: (command: string, args?: unknown) => utilityServer.connector.dispatcher.invoke(AGENT_NAME, command, args),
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

  // ---- Connector and listener -------------------------------------------------
  // The connector settings decide whether and where the one listener runs.
  const { connector } = utilityServer;
  const connectorConfigPath = ["connector"], telemetryConfigPath = ["telemetry"];
  let saved = DEFAULT_CONNECTOR_CONFIG;
  /** `saved` plus this launch's command-line overrides. */
  let effective = DEFAULT_CONNECTOR_CONFIG;
  let trustLan = DEFAULT_TELEMETRY_CONFIG.trustLan;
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

  async function listen(next: ConnectorConfig): Promise<void> {
    const wasAgentEnabled = agentServer.status().enabled;
    let error: string | null = null;
    try {
      if (next.enabled) await utilityServer.configure({ port: next.port, lan: next.scope === "lan", trustLan });
      else await utilityServer.stop();
      effective = next;
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      throw failure;
    } finally {
      connector.setListener(effective, utilityServer.binding, error);
      refreshTelemetryDescriptor();
      if (wasAgentEnabled && !agentServer.status().enabled) await agentMainExecution.cleanup();
    }
  }

  async function applyConnector(patch: object): Promise<void> {
    const nextSaved = validateConnectorConfig({ ...saved, ...patch });
    await listen(validateConnectorConfig({ ...effective, ...patch }));
    await storeMain.write(connectorConfigPath, nextSaved);
    saved = nextSaved;
  }

  /** The Telemetry window edits the same listener. */
  async function applyTelemetrySettings(input: unknown) {
    const current = { port: effective.port, lan: effective.scope === "lan", trustLan };
    const next = planTelemetrySettings(current, current, input).effective;
    trustLan = next.trustLan;
    const edited = input as TelemetrySettingsPatch;
    await applyConnector({
      ...("port" in edited ? { port: next.port } : {}),
      ...("lan" in edited ? { scope: next.lan ? "lan" : "local" } : {}),
    });
    await storeMain.write(telemetryConfigPath, next);
    return utilityServer.status();
  }

  async function readSettings(): Promise<void> {
    try {
      saved = validateConnectorConfig(wireDecode(await storeMain.readOnce(connectorConfigPath, wireEncode(DEFAULT_CONNECTOR_CONFIG))));
      trustLan = loadTelemetrySettings(wireDecode(await storeMain.readOnce(telemetryConfigPath, wireEncode(DEFAULT_TELEMETRY_CONFIG)))).trustLan;
    } catch (error) {
      console.error("[connector] using default settings:", error);
    }
  }

  /** Resolves to Agent options passed on the command line, if any. */
  function start(): Promise<AgentEnableOptions | null> {
    return queueChange(async () => {
      if (closing) return null;
      await readSettings();
      let startup: ReturnType<typeof agentCliStartup> = null;
      try {
        startup = agentCliStartup(process.argv);
      } catch (error) {
        console.error("[agent] invalid startup options:", error);
      }
      const config = { ...saved, ...startup?.listener };
      // Shown with the error if the listener cannot start.
      effective = config;
      try {
        await listen(config);
        return startup?.agent ?? null;
      } catch (error) {
        console.error("[connector] listener failed to start:", error);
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
    }).catch(error => console.error("[connector] listener shutdown failed:", error));
  }

  connector.onState(state => broadcast("connector:state", state));
  handleFrom("connector:state", event => { assertAgentSender(event); return connector.state(); });
  handleFrom("connector:apply", (event, patch) => {
    assertAgentSender(event);
    if (closing) throw new Error("FoveaCam is closing.");
    return queueChange(async () => { await applyConnector(patch); return connector.state(); });
  });
  handleFrom("connector:invoke", async (event, command) => {
    assertAgentSender(event);
    await connector.dispatcher.invoke(USER_NAME, command, undefined);
  });

  handleFrom("connector:cancel", (event, seq) => { assertAgentSender(event); connector.dispatcher.cancel(seq, USER_NAME); });

  const logWatchers = new Map<number, () => void>();
  handleFrom("connector:watch-log", (event, on) => {
    assertAgentSender(event);
    const { sender } = event, { id } = sender;
    logWatchers.get(id)?.();
    if (!on) return [];
    const stop = watchLog(connector.log, batch => pushTo(sender, "connector:operations", batch));
    logWatchers.set(id, () => { stop(); logWatchers.delete(id); });
    sender.once("destroyed", () => logWatchers.get(id)?.());
    return connector.log.all();
  });
  handleFrom("connector:export-log", async event => {
    assertAgentSender(event);
    const options = { defaultPath: "foveacam-connector-log.jsonl", filters: [{ name: "JSON Lines", extensions: ["jsonl"] }] };
    const owner = BrowserWindow.fromWebContents(event.sender);
    const result = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return false;
    await writeFile(result.filePath, connector.log.toJsonl(), "utf8");
    return true;
  });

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

  return { agentRequests, connector, telemetryStore: utilityServer.store, start, stop, enableAgent };
}
