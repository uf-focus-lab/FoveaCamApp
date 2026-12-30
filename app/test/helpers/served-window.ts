// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Pages on the real session client, over a real port to real sessions.
import { expect, vi } from "vitest";
import { Channel, topic, type Endpoint, type SessionSubscription } from "@lib/orchestrator/protocol";
import type { ServerSession } from "@orchestrator/runtime";
import type { Node } from "./render-tree";

/** Stubs the window; its client connects to `sessions`. */
export async function serveWindow(...sessions: ServerSession<any>[]) {
  const { port1, port2 } = new MessageChannel();
  const listeners = new Set<(event: unknown) => void>();
  vi.stubGlobal("window", {
    addEventListener: (_: string, fn: (event: unknown) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (event: unknown) => void) => listeners.delete(fn),
    postMessage() {},
    foveaBridge: {
      onOrchestratorDown: () => {},
      connectOrchestrator: () => { for (const fn of [...listeners]) fn({ data: "orchestrator:port", ports: [port1] }); },
    },
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const endpoint: Endpoint = { post: (data) => port2.postMessage(data), onMessage: (cb) => { port2.onmessage = (e) => cb(e.data); } };
  const server = new Channel(endpoint);
  for (const session of sessions) session.attach(server);
  server.on(topic.subscribe, ({ name, scope }: SessionSubscription) => sessions.find((s) => s.name === name)?.subscribe(server, scope));
  const client = await import("@lib/orchestrator/client");
  return {
    client,
    /** A command was refused, and the page has rendered what follows from it. */
    async refused() {
      await vi.waitFor(() => expect(client.errorTray).toHaveLength(1));
      await new Promise((turn) => setTimeout(turn));
      expect(client.errorTray[0]).toMatchObject({ message: expect.stringContaining("access-denied"), count: 1 });
    },
    close() { port1.close(); port2.close(); vi.unstubAllGlobals(); },
  };
}

export const refuse = async (): Promise<never> => { throw new Error("access-denied"); };
export const mounted = (node: Node): boolean => node.tag === "root" || !!node.parent?.children.includes(node) && mounted(node.parent);
