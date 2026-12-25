// Accessories a session can call, behind the real dispatcher.

import { ConnectorDispatcher, type ProviderRoute } from "@lib/connector/dispatcher";
import { OperationLog } from "@lib/connector/log";
import type { CommandList, InvokeOptions, PendingCall, SessionConnectors } from "@lib/connector/types";

type Handler = (args: any, signal: AbortSignal) => unknown;

export function fakeConnectors(peers: Record<string, Record<string, Handler>> = {}) {
  const routes = new Map<string, ProviderRoute>();
  const listeners = new Set<(peers: readonly CommandList[]) => void>();
  const dispatcher = new ConnectorDispatcher(new OperationLog(), () => {
    for (const listener of listeners) listener(connectors.peers());
  });
  const connectors: SessionConnectors = {
    invoke: <R>(command: string, args?: unknown, options?: InvokeOptions) =>
      dispatcher.invoke("session", command, args, options) as Promise<R>,
    request: <R>(command: string, args?: unknown, options?: InvokeOptions) =>
      dispatcher.request("session", command, args, options) as PendingCall<R>,
    peers: () => dispatcher.lists().filter(l => l.list.length),
    onPeers(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  function join(name: string, commands: Record<string, Handler>): void {
    const route: ProviderRoute = {
      goneCode: "peer_gone",
      call: (command, args, { signal, onAck }) => new Promise((resolve, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        if (signal!.aborted) return reject(signal!.reason);
        Promise.resolve().then(() => { onAck?.(); return commands[command]!(args, signal!); }).then(resolve, reject);
      }),
    };
    routes.set(name, route);
    dispatcher.register(name, route, Object.keys(commands).map(command => ({ name: command, unavailable: null })));
  }
  for (const [name, commands] of Object.entries(peers)) join(name, commands);
  return {
    connectors,
    dispatcher,
    join,
    leave: (name: string) => dispatcher.drop(name, routes.get(name)!),
  };
}
