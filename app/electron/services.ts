// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The one local listener: the connector and the Agent API, their settings and the Agent
// connection descriptor. Trusted execution starts disabled on every launch; listener
// and Agent changes share one transition queue, so a rebind, an enable or quit never race
// descriptor creation or cleanup.
// spec: docs/spec/orchestration/connector.md, docs/spec/orchestration/agent-api.md

import { app, BrowserWindow, clipboard, dialog, type WebContents } from "electron";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import { watchLog } from "../lib/connector/log";
import { DEFAULT_CONNECTOR_CONFIG, type ConnectorConfig } from "../lib/connector/types";
import { validateConnectorConfig } from "../lib/connector/validation";
import { AgentError, type AgentEnableOptions } from "../lib/agent/types";
import { TARGET_CLEAR, TARGET_SHOW } from "@lib/target-display";
import { APPS } from "@lib/windows";
import type { Opening } from "@lib/orchestrator/instance-messages";
import type { InstanceExits } from "@lib/orchestrator/instance-exits";
import { wireDecode, wireEncode } from "@lib/store-codec";
import { AgentInstanceRequests, AgentMainExecution, agentCliStartup } from "./agent-integration";
import { AGENT_NAME, USER_NAME } from "@lib/connector/types";
import { holdOpen } from "./connector-popup";
import { broadcast, handle, handleFrom, pushTo } from "./ipc";
import type { OrchestratorInstances } from "./orchestrator-instances";
import type { StoreMain } from "./store-main";
import { UtilityHttpServer } from "./utility-http";
import type { OpenApp } from "./open-app";
import type { OpenRefusal, WindowManager } from "./window-manager";

/** How long a launch waits for the app to be ready. */
const READY_WAIT_MS = 8_000;
const REFUSED: Partial<Record<OpenRefusal["code"], number>> = { unknown_app: 404, ending: 503, failed: 500 };

export interface ServiceDeps {
  data: string;
  isDev: boolean;
  storeMain: StoreMain;
  registry(): OrchestratorInstances;
  manager(): WindowManager;
  openApp: OpenApp;
  instanceExits(): InstanceExits;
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
    app, manager: deps.manager(), instances, instanceExits: deps.instanceExits,
    request: (id: string, operation: Parameters<typeof agentRequests.request>[1]) => agentRequests.request(id, operation),
    invoke: (command: string, args?: unknown) => utilityServer.connector.dispatcher.invoke(AGENT_NAME, command, args, { as: "agent" }),
  }));

  const agentDescriptorPath = path.join(data, "agent-connection.json");
  const removeAgentDescriptor = () => removeFile(agentDescriptorPath, (error) => { throw error; });
  // A descriptor left by an unclean exit is removed before any UI can read it.
  removeAgentDescriptor();

  const utilityServer = new UtilityHttpServer({
    apps: () => APPS.filter(a => !a.dev || deps.isDev),
    instances,
    request: (id, operation) => agentRequests.request(id, operation),
    launch: async appId => {
      const answer = await deps.openApp(appId, "agent");
      if ("refused" in answer) throw new AgentError(answer.refused.code, answer.refused.reason, REFUSED[answer.refused.code] ?? 409);
      const opening = await Promise.race([answer.ready, sleep(READY_WAIT_MS).then((): Opening => ({ ready: false, reason: "It is still opening." }))]);
      return { appId, instance: answer.instance, ...opening };
    },
    execute: code => agentMainExecution.execute(code),
  });
  const agentServer = utilityServer.agent;
  agentServer.onStatus(status => {
    if (!status.enabled) { agentRequests.disable(); removeAgentDescriptor(); }
    broadcast("agent:status", status);
    utilityServer.connector.setCode(status.enabled);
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

  handle("agent:status", () => agentServer.status());
  handle("agent:enable", (options) => enableAgent(options ?? {}));
  handle("agent:disable", () => queueChange(disableAgentNow));
  handle("agent:copy-connection", () => {
    const connection = agentServer.connection();
    if (connection) clipboard.writeText(JSON.stringify(connection, null, 2));
  });
  app.on("will-quit", removeAgentDescriptor);

  // ---- Connector and listener -------------------------------------------------
  // The connector settings decide whether and where the one listener runs.
  const { connector } = utilityServer;
  const connectorConfigPath = ["connector"];
  let saved = DEFAULT_CONNECTOR_CONFIG;
  /** `saved` plus this launch's command-line overrides. */
  let effective = DEFAULT_CONNECTOR_CONFIG;
  async function listen(next: ConnectorConfig): Promise<void> {
    const wasAgentEnabled = agentServer.status().enabled;
    let error: string | null = null;
    try {
      if (next.enabled) await utilityServer.listen({ port: next.port, lan: next.scope === "lan" });
      else await utilityServer.stop();
      effective = next;
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      throw failure;
    } finally {
      connector.setListener(effective, utilityServer.binding, error);
      if (wasAgentEnabled && !agentServer.status().enabled) await agentMainExecution.cleanup();
    }
  }

  async function applyConnector(patch: object): Promise<void> {
    const nextSaved = validateConnectorConfig({ ...saved, ...patch });
    await listen(validateConnectorConfig({ ...effective, ...patch }));
    await storeMain.write(connectorConfigPath, nextSaved);
    saved = nextSaved;
  }

  async function readSettings(): Promise<void> {
    try {
      saved = validateConnectorConfig(wireDecode(await storeMain.readOnce(connectorConfigPath, wireEncode(DEFAULT_CONNECTOR_CONFIG))));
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
        connector.setListener(effective, null, null);
        await utilityServer.stop();
      }
    }).catch(error => console.error("[connector] listener shutdown failed:", error));
  }

  connector.onState(state => broadcast("connector:state", state));
  handle("connector:state", () => connector.state());
  handle("connector:apply", (patch) => {
    if (closing) throw new Error("FoveaCam is closing.");
    return queueChange(async () => { await applyConnector(patch); return connector.state(); });
  });
  handle("connector:invoke", (command) => connector.dispatcher.invoke(USER_NAME, command, undefined, { as: "operator", doneMs: 0 }));
  handle("telecanvas:show-target", async (show) => {
    await connector.dispatcher.invoke(USER_NAME, show ? TARGET_SHOW : TARGET_CLEAR, undefined, { as: "operator", doneMs: 0 });
  });

  handle("connector:redial", (url) => connector.redial(url));
  handle("connector:cancel", (seq) => connector.dispatcher.cancel(seq, USER_NAME));

  const logWatchers = new Map<number, () => void>();
  handleFrom("connector:watch-log", (event, on) => {
    const { sender } = event, { id } = sender;
    logWatchers.get(id)?.();
    if (!on) return [];
    const stop = watchLog(connector.log, batch => pushTo(sender, "connector:operations", batch));
    logWatchers.set(id, () => { stop(); logWatchers.delete(id); });
    sender.once("destroyed", () => logWatchers.get(id)?.());
    return connector.log.all();
  });
  handleFrom("connector:export-log", async event => {
    const options = { defaultPath: "foveacam-connector-log.jsonl", filters: [{ name: "JSON Lines", extensions: ["jsonl"] }] };
    const owner = BrowserWindow.fromWebContents(event.sender);
    const result = owner ? await holdOpen(owner, () => dialog.showSaveDialog(owner, options)) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return false;
    await writeFile(result.filePath, connector.log.toJsonl(), "utf8");
    return true;
  });

  return { agentRequests, connector, start, stop, enableAgent };
}
