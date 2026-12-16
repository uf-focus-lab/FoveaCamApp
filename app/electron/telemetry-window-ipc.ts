import type { IpcMain, WebContents } from "electron";
import type { TelemetryStatus } from "@lib/telemetry/types";
import { entryFor } from "@lib/windows";
import { isTrustedAgentURL } from "./agent-integration";
import type { InvokeChannels } from "./bridge";
import type { UtilityHttpServer } from "./utility-http";

interface TelemetryWindowIpc {
  ipc: Pick<IpcMain, "handle">;
  server: Pick<UtilityHttpServer, "snapshot" | "store" | "eventDetail" | "connection" |
    "approvePairing" | "denyPairing" | "revokeClient">;
  monitor(): WebContents | undefined;
  rendererRoot: string;
  devUrl?: string;
  apply(patch: unknown): Promise<TelemetryStatus>;
  writeClipboard(text: string): void;
}

type TelemetryChannel = Extract<keyof InvokeChannels, `telemetry:${string}`>;

export function registerTelemetryWindowIpc(deps: TelemetryWindowIpc): void {
  const entry = entryFor("telemetry");
  function handle<K extends TelemetryChannel>(
    channel: K,
    run: (...args: InvokeChannels[K]["args"]) => InvokeChannels[K]["ret"] | Promise<InvokeChannels[K]["ret"]>,
  ) {
    deps.ipc.handle(channel, (event, ...args: InvokeChannels[K]["args"]) => {
      if (event.sender !== deps.monitor() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
          !isTrustedAgentURL(event.sender.getURL(), deps.rendererRoot, [entry], deps.devUrl)) {
        throw new Error("Telemetry controls require the Telemetry window.");
      }
      return run(...args);
    });
  }

  handle("telemetry:snapshot", () => deps.server.snapshot());
  handle("telemetry:history", (topic, cursor) => {
    const page = deps.server.store.query(topic, { limit: 40, cursor: cursor ?? undefined });
    return {
      ...page,
      entries: page.entries.map(({ payload: _payload, metadata: _metadata, ...summary }) => summary),
    };
  });
  handle("telemetry:entry", (topic, seq) =>
    seq === undefined ? deps.server.store.latest(topic) : deps.server.store.get(topic, seq));
  handle("telemetry:event-data", seq => deps.server.eventDetail(seq));
  handle("telemetry:apply-settings", patch => deps.apply(patch));
  handle("telemetry:approve-pairing", id => deps.server.approvePairing(id));
  handle("telemetry:deny-pairing", id => deps.server.denyPairing(id));
  handle("telemetry:revoke-client", id => deps.server.revokeClient(id));
  handle("telemetry:copy-connection", () => {
    const connection = deps.server.connection();
    if (!connection) throw new Error("The telemetry listener is unavailable.");
    deps.writeClipboard(JSON.stringify(connection, null, 2));
  });
}
