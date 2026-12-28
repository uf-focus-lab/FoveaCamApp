// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// An app's sessions on the connector: the commands they offer, who may answer to a
// name, and what they see of the accessories. No socket: only messages between two processes.

import { beforeAll, expect, it, vi } from "vitest";
import { agentContracts } from "@lib/agent/contracts";
import type { ConnectorCommand, InvokeOptions } from "@lib/connector/types";
import { Channel } from "@lib/orchestrator/protocol";
import { manualControl } from "@modules/manual-control/contract";
import { attachConnector } from "@orchestrator/connector-link";
import { Hub, ServerSession } from "@orchestrator/runtime";
import { ConnectorHub } from "../electron/connector-hub";
import { createEndpointPair } from "./fake-endpoint";

beforeAll(() => { agentContracts(); });
const target = { mode: "pixel", value: { x: 1, y: 2 } };
const show: ConnectorCommand = { name: "show", unavailable: null };

/** One app process with Manual Control in it. */
function app(hub: ConnectorHub) {
  const session = new ServerSession("manual-control", manualControl);
  const steer = vi.fn(async (_target: unknown, _ctx?: unknown): Promise<void> => {});
  session.command("steer", steer);
  session.onExpose(() => ({ steer: null }));
  const sessions = new Hub();
  sessions.add(session);
  const link = hub.attachApp(message => queueMicrotask(() => receive(structuredClone(message))));
  const receive = attachConnector(sessions, message => { link.receive(structuredClone(message)); });
  const channel = new Channel(createEndpointPair()[1]);
  return { session, steer, link, open: () => (session.subscribe(channel), session.open()), close: () => session.releaseResources() };
}
const listed = (hub: ConnectorHub) => hub.dispatcher.lists().find(({ peer }) => peer === "manual-control")?.list;
const steer = (hub: ConnectorHub) => hub.dispatcher.request("strip", "manual-control.steer", target);
const untilStopped = (_target: unknown, ctx?: unknown) =>
  new Promise<void>((_, reject) => { const { signal } = ctx as { signal: AbortSignal }; signal.addEventListener("abort", () => reject(signal.reason)); });

it("a session offers its commands while it is open, with the reason one is unavailable", async () => {
  const hub = new ConnectorHub(), { session, open, close } = app(hub);
  session.onMoves(["steer"]);
  session.onExpose(state => ({ steer: state.zoom > 10 ? "Zoom out first" : null }));
  expect(listed(hub)).toBeUndefined();
  open();
  await vi.waitFor(() => expect(listed(hub)).toMatchObject([{ name: "steer", unavailable: null, moves: true }]));
  session.setState("zoom", 12);
  await vi.waitFor(() => expect(listed(hub)).toMatchObject([{ unavailable: "Zoom out first" }]));
  close();
  await vi.waitFor(() => expect(listed(hub)).toBeUndefined());
});

it("a session that names no command offers none", () => {
  const hub = new ConnectorHub(), { session, open } = app(hub);
  session.onExpose(undefined);
  open();
  expect([session.commandList(), hub.state().apps]).toEqual([[], []]);
});

it("a call is acknowledged as its handler is entered, and knows its caller", async () => {
  const hub = new ConnectorHub(), a = app(hub), gate = Promise.withResolvers<void>();
  a.steer.mockImplementation(() => gate.promise);
  a.open();
  await vi.waitFor(() => expect(listed(hub)).toBeDefined());
  const call = steer(hub);
  await call.acked;
  expect(a.steer).toHaveBeenCalledExactlyOnceWith(target, expect.objectContaining({ by: { kind: "peer", name: "strip" } }));
  gate.resolve();
  await expect(call.done).resolves.toBeNull();
});

it("a call ends with app_closed when the session closes, or its process", async () => {
  const hub = new ConnectorHub(), { steer: handler, link, open, close } = app(hub);
  handler.mockImplementation(untilStopped);
  for (const end of [close, link.dispose]) {
    open();
    await vi.waitFor(() => expect(listed(hub)).toBeDefined());
    const call = steer(hub);
    await call.acked;
    end();
    await expect(call.done).rejects.toMatchObject({ code: "app_closed" });
  }
});

it("a name belongs to the process that listed it last; the goodbye of the one before changes nothing", async () => {
  const hub = new ConnectorHub(), first = app(hub), second = app(hub);
  first.steer.mockImplementation(untilStopped);
  first.open();
  await vi.waitFor(() => expect(listed(hub)).toBeDefined());
  const running = steer(hub);
  await running.acked;
  second.open();
  await expect(running.done).rejects.toMatchObject({ code: "app_closed" });
  await vi.waitFor(() => steer(hub).done);
  first.close();
  first.link.dispose();
  const before = second.steer.mock.calls.length;
  await steer(hub).done;
  expect(second.steer.mock.calls.length).toBe(before + 1);
});

it("a session sees the accessories and calls them; it sees no other app", async () => {
  const hub = new ConnectorHub(), call = vi.fn(async (_command: string, args: unknown, { onAck }: InvokeOptions) => { onAck!(); return { shown: args }; });
  const strip = { goneCode: "peer_gone" as const, call };
  const { session } = app(hub), changed = vi.fn();
  session.connectors.onPeers(changed);
  hub.dispatcher.register("other-app", { goneCode: "app_closed", call }, [show]);
  hub.dispatcher.register("strip", strip, [show]);
  await vi.waitFor(() => expect(session.connectors.peers()).toMatchObject([{ peer: "strip", list: [{ name: "show" }] }]));
  await expect(session.connectors.invoke("strip.show", { seed: 7 })).resolves.toEqual({ shown: { seed: 7 } });
  expect(hub.log.all()).toMatchObject([{ who: "manual-control", command: "strip.show", status: "done" }]);
  hub.dispatcher.drop("strip", strip);
  await vi.waitFor(() => expect(session.connectors.peers()).toEqual([]));
  expect(changed).toHaveBeenLastCalledWith([]);
});
