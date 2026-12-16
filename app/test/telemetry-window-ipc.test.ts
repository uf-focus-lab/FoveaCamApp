import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TELEMETRY_CONFIG } from "@lib/telemetry/types";
import { loadTelemetrySettings, planTelemetrySettings, telemetrySettingsPatch } from "@lib/telemetry/settings";
import { agentCliStartup } from "../electron/agent-integration";
import { registerTelemetryWindowIpc } from "../electron/telemetry-window-ipc";
import { UtilityHttpServer } from "../electron/utility-http";

function harness() {
  const handlers = new Map<string, Parameters<IpcMain["handle"]>[1]>();
  const mainFrame = {};
  const devUrl = "http://localhost:5173/";
  const monitor = { mainFrame, getURL: () => devUrl + "windows/telemetry.html?win=telemetry-1" } as WebContents;
  const server = new UtilityHttpServer({
    apps: () => [], instances: () => [], request: async () => null, launch: async () => null, execute: async () => null,
  });
  const connection = {
    httpUrl: "http://127.0.0.1:43182/telemetry/", wsUrl: "ws://127.0.0.1:43182/telemetry/",
    trustLan: false, serverId: "fixture-server",
  };
  vi.spyOn(server, "connection").mockReturnValue(connection);
  const apply = vi.fn(async (patch: unknown) => {
    const status = server.status();
    return { ...status, config: planTelemetrySettings(status.config, status.config, patch).effective };
  });
  const writeClipboard = vi.fn();
  registerTelemetryWindowIpc({
    ipc: { handle: (channel, handler) => { handlers.set(channel, handler); } },
    server, monitor: () => monitor, rendererRoot: "/renderer", devUrl, apply, writeClipboard,
  });
  const event = { sender: monitor, senderFrame: mainFrame } as IpcMainInvokeEvent;
  return { handlers, event, mainFrame, monitor, server, apply, writeClipboard, connection };
}

describe("Telemetry window IPC", () => {
  it("restricts every operation to the existing monitor's trusted top frame", () => {
    const { handlers, event, monitor, writeClipboard } = harness();
    for (const handler of handlers.values()) {
      expect(() => handler({ ...event, sender: { ...monitor } } as IpcMainInvokeEvent)).toThrow("Telemetry window");
      expect(() => handler({ ...event, senderFrame: {} } as IpcMainInvokeEvent)).toThrow("Telemetry window");
    }
    vi.spyOn(monitor, "getURL").mockReturnValue("http://localhost:5173/windows/welcome.html");
    expect(() => handlers.get("telemetry:copy-connection")!(event)).toThrow("Telemetry window");
    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it("delivers bounded history summaries and retrieves selected data and connection details on request", () => {
    const { handlers, event, server, writeClipboard, connection } = harness();
    const entry = server.store.publish("ground/truth", { payload: { kind: "live" }, metadata: { foo: 7 } }, { transport: "http" });
    const page = handlers.get("telemetry:history")!(event, entry.topic, null);
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ seq: entry.seq, source: { transport: "http" } });
    expect(page.entries[0]).not.toHaveProperty("payload");
    expect(page.entries[0]).not.toHaveProperty("metadata");
    expect(handlers.get("telemetry:entry")!(event, entry.topic, entry.seq)).toEqual(entry);
    expect(handlers.get("telemetry:entry")!(event, entry.topic, entry.seq + 1)).toBeNull();
    expect(handlers.get("telemetry:snapshot")!(event)).not.toHaveProperty("token");
    handlers.get("telemetry:copy-connection")!(event);
    expect(writeClipboard).toHaveBeenCalledWith(JSON.stringify(connection, null, 2));
  });

  it("forwards approval, rejection and revocation only through the monitor handlers", () => {
    const { handlers, event, server } = harness();
    const approve = vi.spyOn(server, "approvePairing").mockImplementation(() => {});
    const deny = vi.spyOn(server, "denyPairing").mockImplementation(() => {});
    const revoke = vi.spyOn(server, "revokeClient").mockImplementation(() => {});
    handlers.get("telemetry:approve-pairing")!(event, "approval-id");
    handlers.get("telemetry:deny-pairing")!(event, "rejection-id");
    handlers.get("telemetry:revoke-client")!(event, "client-id");
    expect(approve).toHaveBeenCalledExactlyOnceWith("approval-id");
    expect(deny).toHaveBeenCalledExactlyOnceWith("rejection-id");
    expect(revoke).toHaveBeenCalledExactlyOnceWith("client-id");
  });

  it("persists a Trust LAN edit without saving one-launch CLI port or LAN overrides", async () => {
    const { handlers, event, apply } = harness();
    const startup = agentCliStartup(["--agent-api", "--agent-api-port=48952", "--agent-api-host=0.0.0.0"]);
    const effective = { ...DEFAULT_TELEMETRY_CONFIG, ...startup!.listener };
    const patch = telemetrySettingsPatch(effective, { ...effective, trustLan: false });
    await handlers.get("telemetry:apply-settings")!(event, patch);
    expect(apply).toHaveBeenCalledExactlyOnceWith({ trustLan: false });
    const planned = planTelemetrySettings(DEFAULT_TELEMETRY_CONFIG, effective, patch);
    expect(planned.effective).toEqual({ port: 48952, lan: true, trustLan: false });
    expect(planned.saved).toEqual({ port: 0, lan: false, trustLan: false });
    const nextLaunch = planTelemetrySettings(planned.saved, planned.saved, {});
    expect(nextLaunch.effective).toEqual(planned.saved);
  });

  it("migrates legacy Trust LAN settings, preserving the listener binding", () => {
    const legacy = { port: 43182, lan: true, allowedOrigins: ["http://mirrorlink.local"] };
    const migrated = loadTelemetrySettings(legacy);
    expect(migrated).toEqual({ port: 43182, lan: true, trustLan: true });
    expect(loadTelemetrySettings({ ...legacy, authentication: "lan" }).trustLan).toBe(true);
    expect(loadTelemetrySettings({ ...legacy, authentication: "off" }).trustLan).toBe(true);
    expect(loadTelemetrySettings({ ...legacy, authentication: "all" }).trustLan).toBe(false);
    expect(loadTelemetrySettings({ ...legacy, authentication: "all", trustLan: true }).trustLan).toBe(true);
    expect(() => loadTelemetrySettings({ ...legacy, authentication: "remote" })).toThrow(/authentication/);
    expect(() => planTelemetrySettings(migrated, migrated, { trustLan: undefined })).toThrow(/Trust LAN/);
    expect(() => planTelemetrySettings(migrated, migrated, { allowedOrigins: [] })).toThrow(/settings update/);
  });
});
