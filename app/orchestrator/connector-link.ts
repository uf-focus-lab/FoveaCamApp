// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The app process's end of the connector: publishes each session's command list, runs
// calls to its commands, and carries the calls sessions make to accessories.
// spec: docs/spec/orchestration/connector.md#app-commands

import { ConnectorEndpoint } from "../lib/connector/endpoint.js";
import type { AppConnectorMessage, CommandList, ConnectorCommand, InvokeOptions, PendingCall } from "../lib/connector/types.js";
import { report } from "./diagnostics.js";
import type { Hub, ServerSession } from "./runtime.js";

const REFRESH_MS = 100;

/** Returns the receiver for messages from main. */
export function attachConnector(hub: Hub, post: (message: AppConnectorMessage) => void): (data: unknown) => boolean {
  const endpoints = new Map<string, ConnectorEndpoint>();
  const peers = new Map<string, CommandList>();
  const peerListeners = new Set<(peers: readonly CommandList[]) => void>();
  const peerLists = () => [...peers.values()];

  hub.eachSession((session) => {
    const { name } = session;
    const endpoint = new ConnectorEndpoint(
      message => post({ type: "connector", session: name, message }),
      ({ command, args }, { ack, signal, progress }) => {
        ack();
        return session.invokeCommand(command, args, { signal, progress });
      },
    );
    endpoints.set(name, endpoint);
    session.connectors = {
      invoke: <R>(command: string, args?: unknown, options?: InvokeOptions) =>
        endpoint.invoke(command, args, options) as Promise<R>,
      request: <R>(command: string, args?: unknown, options?: InvokeOptions) =>
        endpoint.request(command, args, options) as PendingCall<R>,
      peers: peerLists,
      onPeers: (listener) => {
        peerListeners.add(listener);
        return () => peerListeners.delete(listener);
      },
    };
    publishCommands(session, list => post({ type: "connector", session: name, message: { type: "commands", peer: name, list } }));
  });

  return (data) => {
    const envelope = data as AppConnectorMessage | null;
    if (envelope?.type !== "connector") return false;
    const { session, message } = envelope;
    if (message.type === "commands") {
      if (message.list.length) peers.set(message.peer, { peer: message.peer, list: message.list });
      else peers.delete(message.peer);
      const lists = peerLists();
      for (const listener of peerListeners) listener(lists);
    } else if (session !== null && message.type !== "hello" && (message.type !== "error" || message.id !== null)) {
      endpoints.get(session)?.receive(message);
    }
    return true;
  };
}

/** Send the list when the session opens, when it closes, and when an availability changed. */
function publishCommands(session: ServerSession<any>, send: (list: ConnectorCommand[]) => void): void {
  let sent = "[]";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => {
    clearTimeout(timer);
    timer = undefined;
    let list: ConnectorCommand[] = [];
    try { list = session.commandList(); }
    catch (error) { report(session.name, `expose: ${error instanceof Error ? error.message : String(error)}`); }
    const key = JSON.stringify(list.map(({ name, unavailable }) => [name, unavailable]));
    if (key === sent) return;
    sent = key;
    send(list);
  };
  session.observeAgent((event) => {
    if ((event as { kind?: string }).kind === "idle") refresh();
    else timer ??= setTimeout(refresh, REFRESH_MS);
  });
}
