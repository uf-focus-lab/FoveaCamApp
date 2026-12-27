import { once } from "node:events";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentContracts } from "@lib/agent/contracts";
import type { AgentOperation } from "@lib/agent/types";
import type { ConnectorHub } from "../electron/connector-hub";
import { UtilityHttpServer } from "../electron/utility-http";
import { ConnectorEndpoint, type InvokeHandler } from "../lib/connector/endpoint";
import { LOG_CAPACITY, OperationLog, watchLog } from "../lib/connector/log";
import { ConnectorError, type CommandList, type ConnectorCommand, type ConnectorMessage } from "../lib/connector/types";
import { Channel, type Contract } from "../lib/orchestrator/protocol";
import { manualControl } from "../modules/manual-control/contract";
import { splitTracking } from "../modules/split-tracking/contract";
import { attachConnector } from "../orchestrator/connector-link";
import { AgentRuntime } from "../orchestrator/agent-runtime";
import { Hub, ServerSession } from "../orchestrator/runtime";
import { createEndpointPair } from "./fake-endpoint";

beforeAll(() => { agentContracts(); });
const servers: UtilityHttpServer[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  sockets.splice(0).forEach(ws => ws.close());
  await Promise.all(servers.splice(0).map(s => s.stop()));
});

async function launch(request: (operation: AgentOperation) => Promise<unknown> = async () => null) {
  const server = new UtilityHttpServer({ apps: () => [], instances: () => [{ id: "hw-1", phase: "live" }], request: (_id, operation) => request(operation) });
  servers.push(server);
  await server.listen({ port: 0, lan: false });
  return { server, hub: server.connector, port: server.binding!.port };
}

const show: ConnectorCommand = {
  name: "show", unavailable: null,
  args: { type: "object", properties: { seed: { type: "number" } }, required: ["seed"], additionalProperties: false },
};

/** What an accessory page does: hello, its command list, then calls both ways. */
async function accessory(port: number, name: string, list: ConnectorCommand[] = [], handler: InvokeHandler = () => null, acknowledges = true) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  sockets.push(ws);
  await once(ws as unknown as NodeJS.EventEmitter, "open");
  const seen: ConnectorMessage[] = [];
  const lists = new Map<string, CommandList["list"]>();
  const send = (message: unknown) => ws.send(JSON.stringify(message));
  const endpoint = new ConnectorEndpoint(send, (call, context) => { if (acknowledges) context.ack(); return handler(call, context); });
  ws.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data) as ConnectorMessage;
    seen.push(message);
    if (message.type === "commands") lists.set(message.peer, message.list);
    else if (message.type !== "hello" && message.id !== null) endpoint.receive(message as Parameters<typeof endpoint.receive>[0]);
  });
  send({ type: "hello", name, kind: "test" });
  if (list.length) send({ type: "commands", list });
  await vi.waitFor(() => expect(seen.some(m => m.type === "hello" || m.type === "error")).toBe(true));
  return { ws, seen, lists, send, endpoint, invoke: endpoint.invoke.bind(endpoint), request: endpoint.request.bind(endpoint) };
}

const onceAborted = (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

const listed = (hub: ConnectorHub, provider: string, count = 1) =>
  vi.waitFor(() => expect(hub.dispatcher.lists().find(l => l.peer === provider)?.list).toHaveLength(count));

/** One app process: a real session behind the message channel main uses. */
function manual() {
  const session = new ServerSession("manual-control", manualControl);
  session.command("steer", async () => {});
  session.command("previewVolts", async () => []);
  return session.onExpose(() => ({ steer: null }));
}
function app<C extends Contract = typeof manualControl>(hub: ConnectorHub, session = manual() as unknown as ServerSession<C>) {
  const sessions = new Hub();
  sessions.add(session);
  const agent = new AgentRuntime(sessions);
  const link = hub.attachApp(message => queueMicrotask(() => receive(structuredClone(message))));
  const receive = attachConnector(sessions, message => { link.receive(structuredClone(message)); });
  const [, far] = createEndpointPair();
  const channel = new Channel(far);
  return { session, agent, link, open: () => session.subscribe(channel), close: () => session.unsubscribe(channel) };
}
const target = { mode: "pixel", value: { x: 1, y: 2 } };
const operations = (hub: ConnectorHub) => hub.log.all().map(({ who, command, status, error }) => ({ who, command, status, code: error?.code }));

describe("accessories", () => {
  it("registers a list, and a new hello with the same name replaces the old accessory", async () => {
    const { hub, port } = await launch();
    const first = await accessory(port, "strip", [show]);
    await listed(hub, "strip");
    const closed = once(first.ws as unknown as NodeJS.EventEmitter, "close");
    await accessory(port, "strip");
    await closed;
    expect(hub.state().peers).toMatchObject([{ name: "strip", kind: "test", commands: [] }]);
  });

  it("refuses reserved names, malformed messages and calls before hello", async () => {
    const { hub, port } = await launch();
    for (const name of ["mirror-link", "operator", "Operator", "agent", "Agent", "USER", "Session"])
      expect((await accessory(port, name)).seen).toMatchObject([{ type: "error", id: null, code: "bad_name" }]);
    const strip = await accessory(port, "strip");
    strip.send({ type: "invoke", command: "x.y" });
    strip.send({ type: "commands", list: [show, show] });
    await vi.waitFor(() => expect(strip.seen.filter(m => m.type === "error")).toMatchObject([{ code: "bad_message" }, { code: "bad_name" }]));
    expect(hub.state().peers).toHaveLength(1);
  });

  it("refuses a list with an unreadable schema and keeps pushing state", async () => {
    const { hub, port } = await launch();
    const strip = await accessory(port, "strip", [show]);
    await listed(hub, "strip");
    const pushed = vi.fn();
    hub.onState(pushed);
    strip.send({ type: "commands", list: [{ name: "x", args: { anyOf: {} } }] });
    await vi.waitFor(() => expect(strip.seen.at(-1)).toMatchObject({ type: "error", id: null, code: "bad_message" }));
    await vi.waitFor(() => expect(pushed).toHaveBeenCalled());
    expect(hub.state().peers).toMatchObject([{ name: "strip", commands: [{ name: "show" }] }]);
  });

  it("shows a command whose schema cannot be evaluated as not runnable", async () => {
    const { hub } = await launch();
    const args = { anyOf: {} } as unknown as ConnectorCommand["args"];
    hub.dispatcher.register("odd", { goneCode: "app_closed", call: async () => null }, [{ name: "x", args, unavailable: null }]);
    expect(hub.state().apps).toMatchObject([{ name: "odd", commands: [{ name: "x", runnable: false }] }]);
  });

  it("answers a refused invoke under its own id", async () => {
    const { hub, port } = await launch();
    const strip = await accessory(port, "strip");
    await expect(strip.invoke("c".repeat(1000))).rejects.toMatchObject({ code: "bad_message" });
    expect(hub.log.all()).toEqual([]);
  });

  it("drops an accessory whose message is over 4 MiB", async () => {
    const { hub, port } = await launch();
    const strip = await accessory(port, "strip");
    const closed = once(strip.ws as unknown as NodeJS.EventEmitter, "close");
    strip.send({ type: "progress", id: 1, value: "x".repeat(4 * 1024 * 1024) });
    await closed;
    await vi.waitFor(() => expect(hub.state().peers).toEqual([]));
  });

  it("ignores everything a replaced accessory still sends", async () => {
    const { hub, port } = await launch();
    const old = await accessory(port, "strip", [show]);
    await listed(hub, "strip");
    const table = await accessory(port, "table", [{ name: "move", unavailable: null }], () => "moved");
    await listed(hub, "table");
    const socket = [...(hub as unknown as { peers: Map<string, { ws: { emit(kind: "message", data: Buffer): void } }> }).peers.values()][0].ws;
    const next = await accessory(port, "strip", [show], () => "new");
    await listed(hub, "strip");
    const late = (message: unknown) => socket.emit("message", Buffer.from(JSON.stringify(message)));
    late({ type: "invoke", id: 1, command: "table.move" });
    late({ type: "commands", list: [{ name: "stale", unavailable: null }] });
    late({ type: "hello", name: "strip", kind: "old" });
    expect(hub.log.all()).toEqual([]);
    expect(hub.state().peers.find(p => p.name === "strip")).toMatchObject({ kind: "test", commands: [{ name: "show" }] });
    await expect(table.invoke("strip.show", { seed: 1 })).resolves.toBe("new");
    expect(next.ws.readyState).toBe(WebSocket.OPEN);
    expect(old.seen.some(m => m.type === "done")).toBe(false);
  });

  it("fails a call to an accessory that drops mid-call", async () => {
    const { hub, port } = await launch();
    const strip = await accessory(port, "strip", [show], () => new Promise(() => {}));
    await listed(hub, "strip");
    const call = hub.dispatcher.invoke("agent", "strip.show", { seed: 1 });
    strip.ws.close();
    await expect(call).rejects.toMatchObject({ code: "peer_gone" });
    expect(hub.dispatcher.lists()).toEqual([]);
  });

  it("cancels the calls of an accessory that drops", async () => {
    const { hub, port } = await launch();
    let stopped: AbortSignal | undefined;
    await accessory(port, "strip", [show], (_call, { signal }) => { stopped = signal; return new Promise(() => {}); });
    await listed(hub, "strip");
    const caller = await accessory(port, "table");
    void caller.invoke("strip.show", { seed: 1 }).catch(() => {});
    await vi.waitFor(() => expect(stopped).toBeDefined());
    caller.ws.close();
    await vi.waitFor(() => expect(stopped!.aborted).toBe(true));
    expect(operations(hub)).toEqual([{ who: "table", command: "strip.show", status: "error", code: "cancelled" }]);
  });

  it("frees a command only when its handler has returned, though the caller is answered at once", async () => {
    const { hub, port } = await launch();
    const finish: (() => void)[] = [];
    const ignoresCancel: InvokeHandler = (_call, { progress }) => new Promise(resolve => finish.push(() => { progress("late"); resolve("late"); }));
    await accessory(port, "strip", [show], ignoresCancel);
    await listed(hub, "strip");
    const invoke = (doneMs?: number) => hub.dispatcher.invoke("agent", "strip.show", { seed: 1 }, { doneMs });
    await expect(invoke(20)).rejects.toMatchObject({ code: "timeout" });
    await expect(invoke()).rejects.toMatchObject({ code: "busy", message: "strip.show was stopped but has not returned yet." });
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    const reason = () => hub.state().peers[0].commands[0].unavailable;
    expect(reason()).toBe("stopped, has not returned yet");
    finish[0]();
    await vi.waitFor(() => expect(reason()).toBeNull());
    await vi.waitFor(async () => expect(await invoke(20).catch(error => error.code)).toBe("timeout"));
    expect(finish).toHaveLength(2);
    expect(hub.log.all()[0]).toMatchObject({ status: "error", error: { code: "timeout" } });
    expect(hub.log.all()[0].progress).toBeUndefined();
  });

  it("lets the operator cancel any running call by its log number", async () => {
    const { hub, port } = await launch();
    await accessory(port, "strip", [show], (_call, { signal }) => onceAborted(signal));
    await listed(hub, "strip");
    const call = hub.dispatcher.invoke("agent", "strip.show", { seed: 1 });
    const { seq } = hub.log.all()[0];
    hub.dispatcher.cancel(seq, "user");
    await expect(call).rejects.toMatchObject({ code: "cancelled", message: "Cancelled by user." });
    expect(hub.log.all()[0]).toMatchObject({ status: "error", error: { code: "cancelled", message: "Cancelled by user." } });
    expect(() => hub.dispatcher.cancel(seq, "user")).toThrow(`Operation ${seq} is not a running command.`);
  });

  it("names every refusal: busy, timeout, cancelled, unavailable, invalid_args, unknown_command, own code", async () => {
    const { hub, port } = await launch();
    const list = [show, { name: "off", unavailable: "strip is cooling" }, { name: "fail", unavailable: null }];
    await accessory(port, "strip", list, ({ command }, { signal }) => {
      if (command === "fail") throw new ConnectorError("no_power", "The strip has no power.");
      return onceAborted(signal);
    });
    await listed(hub, "strip", 3);
    const caller = await accessory(port, "table");
    const pending = caller.invoke("strip.show", { seed: 1 }, { doneMs: 40 });
    await expect(caller.invoke("strip.show", { seed: 2 })).rejects.toMatchObject({ code: "busy" });
    await expect(pending).rejects.toMatchObject({ code: "timeout" });
    await expect(caller.invoke("strip.fail")).rejects.toMatchObject({ code: "no_power" });
    const stop = new AbortController();
    const cancelled = caller.invoke("strip.show", { seed: 3 }, { signal: stop.signal });
    stop.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "cancelled" });
    await expect(caller.invoke("strip.off")).rejects.toMatchObject({ code: "unavailable", message: "strip is cooling" });
    await expect(caller.invoke("strip.show", { seed: "x" })).rejects.toMatchObject({ code: "invalid_args" });
    await expect(caller.invoke("strip.show", { seed: 1, speed: 2 })).rejects.toMatchObject({ code: "invalid_args", message: "$.speed: unknown property" });
    await expect(caller.invoke("strip.nothing")).rejects.toMatchObject({ code: "unknown_command" });
    expect(operations(hub).map(o => o.code)).toEqual(["timeout", "busy", "no_power", "cancelled", "unavailable", "invalid_args", "invalid_args", "unknown_command"]);
  });
});

describe("acknowledgement and completion", () => {
  const wire = (messages: ConnectorMessage[]) => messages.map(m => m.type).filter(type => type !== "hello" && type !== "commands");
  const never: InvokeHandler = () => new Promise(() => {});

  it("relays the provider's ack, then its completion, and logs both", async () => {
    const { hub, port } = await launch();
    let finish!: (value: unknown) => void;
    await accessory(port, "strip", [show], () => new Promise(resolve => { finish = resolve; }));
    await listed(hub, "strip");
    const table = await accessory(port, "table");
    const call = table.request("strip.show", { seed: 1 });
    await call.acked;
    expect(hub.log.all()[0]).toMatchObject({ status: "acked", ackedAfterMs: expect.any(Number) });
    expect(hub.log.all()[0].durationMs).toBeUndefined();
    finish("shown");
    await expect(call.done).resolves.toBe("shown");
    expect(wire(table.seen)).toEqual(["ack", "done"]);
    expect(hub.log.all()[0]).toMatchObject({ status: "done", result: "shown", durationMs: expect.any(Number) });
  });

  it("never acks for an accessory: a silent one fails no_ack and is told to cancel", async () => {
    const { hub, port } = await launch();
    const strip = await accessory(port, "strip", [show], never, false);
    await listed(hub, "strip");
    const table = await accessory(port, "table");
    const onAck = vi.fn();
    const call = table.invoke("strip.show", { seed: 1 }, { ackMs: 300, onAck });
    await vi.waitFor(() => expect(wire(strip.seen)).toEqual(["invoke"]));
    expect(hub.log.all()[0].status).toBe("sent");
    await expect(call).rejects.toMatchObject({ code: "no_ack", message: "No acknowledgement within 300 ms." });
    await vi.waitFor(() => expect(wire(strip.seen)).toEqual(["invoke", "cancel"]));
    expect(onAck).not.toHaveBeenCalled();
    expect(wire(table.seen)).toEqual(["error"]);
    expect(hub.log.all()[0]).toMatchObject({ status: "error", error: { code: "no_ack" } });
    await expect(table.invoke("strip.show", { seed: 1 })).rejects.toMatchObject({ code: "busy" });
  });

  it("answers a refused call with one error and no ack", async () => {
    const { hub, port } = await launch();
    await accessory(port, "strip", [show, { name: "off", unavailable: "cooling" }], never);
    await listed(hub, "strip", 2);
    const table = await accessory(port, "table");
    await table.request("strip.show", { seed: 1 }).acked;
    const from = table.seen.length;
    const refused: [string, unknown, string][] = [
      ["strip.show", { seed: 1 }, "busy"], ["strip.show", {}, "invalid_args"], ["strip.off", null, "unavailable"], ["strip.gone", null, "unknown_command"],
    ];
    for (const [command, args, code] of refused) await expect(table.request(command, args).acked).rejects.toMatchObject({ code });
    expect(wire(table.seen.slice(from))).toEqual(refused.map(() => "error"));
  });

  it("bounds only the completion with doneMs, and 0 leaves it unbounded", async () => {
    const { hub } = await launch();
    const call = vi.fn((_command: string, _args: unknown, { onAck }: { onAck?(): void }) => { onAck!(); return new Promise(() => {}); });
    hub.dispatcher.register("arm", { goneCode: "peer_gone", call }, [{ name: "move", unavailable: null }]);
    vi.useFakeTimers();
    try {
      const unbounded = hub.dispatcher.request("agent", "arm.move", null, { doneMs: 0 });
      await vi.advanceTimersByTimeAsync(48 * 3_600_000);
      expect(hub.log.all()[0].status).toBe("acked");
      unbounded.cancel();
      await expect(unbounded.done).rejects.toMatchObject({ code: "cancelled" });
      for (const options of [{ ackMs: 0 }, { doneMs: -1 }, { doneMs: NaN }])
        await expect(hub.dispatcher.invoke("agent", "arm.move", null, options)).rejects.toMatchObject({ code: "invalid_args" });
    } finally { vi.useRealTimers(); }
  });

  it("cancels before and after the ack", async () => {
    const { hub, port } = await launch();
    let accept: (() => void) | undefined;
    const strip = await accessory(port, "strip", [show], (_call, { ack, signal }) => { accept = ack; return onceAborted(signal); }, false);
    await listed(hub, "strip");
    const table = await accessory(port, "table");
    const invoked = (n: number) => vi.waitFor(() => expect(wire(strip.seen).filter(type => type === "invoke")).toHaveLength(n));
    const early = table.request("strip.show", { seed: 1 });
    await invoked(1);
    early.cancel();
    await expect(early.acked).rejects.toMatchObject({ code: "cancelled" });
    await vi.waitFor(() => expect(hub.dispatcher.stopping().size).toBe(0));
    const late = table.request("strip.show", { seed: 1 });
    await invoked(2);
    accept!();
    await late.acked;
    late.cancel();
    await expect(late.done).rejects.toMatchObject({ code: "cancelled" });
  });

  it("fails with peer_gone when the accessory leaves between ack and completion", async () => {
    const { hub, port } = await launch();
    const strip = await accessory(port, "strip", [show], never);
    await listed(hub, "strip");
    const call = hub.dispatcher.request("agent", "strip.show", { seed: 1 });
    await call.acked;
    strip.ws.close();
    await expect(call.done).rejects.toMatchObject({ code: "peer_gone" });
  });

  it("acks a session's command when its handler is entered", async () => {
    const { hub } = await launch();
    const { session, open } = app(hub);
    let finish!: () => void;
    const steer = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    session.command("steer", steer);
    open();
    await listed(hub, "manual-control");
    const call = hub.dispatcher.request("agent", "manual-control.steer", target);
    await call.acked;
    expect(steer).toHaveBeenCalledOnce();
    finish();
    await expect(call.done).resolves.toBeNull();
  });
});

describe("app sessions", () => {
  it("offers commands while open, with the reason one is unavailable, and an accessory calls them", async () => {
    const { hub, port } = await launch();
    const { session, open, close } = app(hub);
    const steer = vi.fn(async (_arg: unknown, ctx?: { progress?(value: unknown): void }) => { ctx?.progress?.("half"); });
    session.command("steer", steer);
    session.onMoves(["steer"]);
    session.onExpose(state => ({ steer: state.zoom > 10 ? "Zoom out first" : null }));
    const table = await accessory(port, "table");
    expect(table.lists.size).toBe(0);
    open();
    await vi.waitFor(() => expect(table.lists.get("manual-control")).toMatchObject([{ name: "steer", unavailable: null, moves: true }]));
    const onProgress = vi.fn();
    await expect(table.invoke("manual-control.steer", target, { onProgress })).resolves.toBeNull();
    expect(steer.mock.calls[0][0]).toEqual(target);
    expect(onProgress).toHaveBeenCalledWith("half");
    session.setState("zoom", 12);
    await vi.waitFor(() => expect(table.lists.get("manual-control")).toMatchObject([{ unavailable: "Zoom out first" }]));
    await expect(table.invoke("manual-control.steer", target)).rejects.toMatchObject({ code: "unavailable", message: "Zoom out first" });
    close();
    await vi.waitFor(() => expect(table.lists.get("manual-control")).toEqual([]));
  });

  it("offers nothing unless the session lists it", async () => {
    const { hub, port } = await launch();
    const { session, open } = app(hub);
    session.onExpose(undefined);
    const table = await accessory(port, "table");
    open();
    expect(session.commandList()).toEqual([]);
    await expect(table.invoke("manual-control.steer", target)).rejects.toMatchObject({ code: "unknown_command" });
    expect(hub.state().apps).toEqual([]);
  });

  it("ends a call with app_closed when the session or its process closes", async () => {
    const { hub } = await launch();
    const { session, link, open, close } = app(hub);
    session.command("steer", async (_target, ctx) => { await onceAborted(ctx!.signal!); });
    for (const end of [close, link.dispose]) {
      open();
      await vi.waitFor(() => expect(hub.state().apps).toHaveLength(1));
      const call = hub.dispatcher.invoke("agent", "manual-control.steer", target);
      end();
      await expect(call).rejects.toMatchObject({ code: "app_closed" });
    }
  });

  it("gives a session name to the app process that listed it last", async () => {
    const { hub } = await launch();
    const [first, second] = [app(hub), app(hub)];
    first.session.command("steer", async (_target, ctx) => { await onceAborted(ctx!.signal!); });
    const steer = vi.fn(async () => {});
    second.session.command("steer", steer);
    first.open();
    await listed(hub, "manual-control");
    const running = hub.dispatcher.invoke("agent", "manual-control.steer", target);
    second.open();
    await expect(running).rejects.toMatchObject({ code: "app_closed" });
    expect(hub.state().apps).toMatchObject([{ name: "manual-control" }]);
    await vi.waitFor(() => hub.dispatcher.invoke("agent", "manual-control.steer", target));
    expect(steer).toHaveBeenCalledOnce();
    first.close();
    first.link.dispose();
    await hub.dispatcher.invoke("agent", "manual-control.steer", target);
    expect(steer).toHaveBeenCalledTimes(2);
  });

  it("sees accessories and calls their commands", async () => {
    const { hub, port } = await launch();
    const { session } = app(hub);
    const changed = vi.fn();
    session.connectors.onPeers(changed);
    const strip = await accessory(port, "strip", [show], ({ args }) => ({ shown: args }));
    await vi.waitFor(() => expect(session.connectors.peers()).toMatchObject([{ peer: "strip", list: [{ name: "show" }] }]));
    await expect(session.connectors.invoke("strip.show", { seed: 7 })).resolves.toEqual({ shown: { seed: 7 } });
    expect(operations(hub)).toEqual([{ who: "manual-control", command: "strip.show", status: "done", code: undefined }]);
    strip.ws.close();
    await vi.waitFor(() => expect(session.connectors.peers()).toEqual([]));
    expect(changed).toHaveBeenLastCalledWith([]);
  });
});

describe("claims", () => {
  const holders = (session: ServerSession<any>) => (session.agentSnapshot() as { status: { claims?: Record<string, string> } }).status.claims;
  const splitApp = (hub: ConnectorHub) => app(hub, new ServerSession("split-tracking", splitTracking));

  it("runs one per peer at a time each, under the caller's own name, until the peer leaves", async () => {
    const { hub, port } = await launch();
    const { session, open } = splitApp(hub);
    open();
    await listed(hub, "split-tracking", 2);
    const [strip, table] = [await accessory(port, "strip"), await accessory(port, "table")];
    const onProgress = vi.fn();
    const mine = strip.invoke("split-tracking.claim", { paths: ["gains.kp"] }, { onProgress });
    mine.catch(() => {});
    await vi.waitFor(() => expect(onProgress).toHaveBeenCalledWith({ rev: 0, set: { "gains.kp": 0.5 } }));
    // The name is the connection's, whatever the message says.
    table.send({ type: "invoke", id: 99, command: "split-tracking.patch", args: { set: { "gains.kp": 1 }, base: 0 }, by: "strip" });
    await vi.waitFor(() => expect(table.seen.at(-1)).toMatchObject({ type: "error", id: 99, code: "refused", message: "gains.kp is controlled by strip" }));
    table.invoke("split-tracking.claim", { paths: ["gains.ki"] }).catch(() => {});
    await vi.waitFor(() => expect(holders(session)).toEqual({ "gains.kp": "strip", "gains.ki": "table" }));
    await expect(strip.invoke("split-tracking.patch", { set: { "gains.kp": 1 }, base: 0 })).resolves.toMatchObject({ set: { "gains.kp": 1 } });
    await expect(strip.invoke("split-tracking.patch", { set: { "gains.kp": 1 } })).rejects.toMatchObject({ code: "invalid_args" });
    strip.ws.close();
    await vi.waitFor(() => expect(holders(session)).toEqual({ "gains.ki": "table" }));
  });

  it("over HTTP lasts as long as its request, and one caller holds eight at most", async () => {
    const { hub, port } = await launch();
    const { session, open } = splitApp(hub);
    open();
    await accessory(port, "arm", [{ name: "hold", unavailable: null, open: true }], (_message, { signal }) => onceAborted(signal));
    await listed(hub, "split-tracking", 2);
    await listed(hub, "arm");
    const claim = (query: string, signal?: AbortSignal) => fetch(`http://127.0.0.1:${port}/agent/v1/commands/split-tracking.claim${query}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ argument: { paths: ["gains.kp"] } }), signal });
    const refused = await claim("?wait=ack");
    expect([refused.status, await refused.json()]).toMatchObject([400, { error: { code: "invalid_wait" } }]);
    const client = new AbortController();
    claim("", client.signal).catch(() => {});
    await vi.waitFor(() => expect(holders(session)).toEqual({ "gains.kp": "Agent" }));
    client.abort();
    await vi.waitFor(() => expect(holders(session)).toEqual({}));

    const strip = await accessory(port, "strip");
    const holds = Array.from({ length: 8 }, () => strip.request("arm.hold"));
    await Promise.all(holds.map(({ acked }) => acked));
    await expect(strip.invoke("split-tracking.claim", { paths: ["gains.kp"] })).rejects.toMatchObject({ code: "busy" });
    holds[0]!.cancel();
    await expect(holds[0]!.done).rejects.toMatchObject({ code: "cancelled" });
    await vi.waitFor(async () => {
      const mine = strip.request("split-tracking.claim", { paths: ["gains.kp"] });
      mine.done.catch(() => {});
      await mine.acked;
    });
    for (const { done } of holds) done.catch(() => {});
  });

  it("held over HTTP counts against none of the 16 pending requests", async () => {
    const { hub, port } = await launch();
    const slow = Array.from({ length: 9 }, (_, n) => ({ name: `slow${n}`, unavailable: null }));
    const running: string[] = [];
    await accessory(port, "arm", [{ name: "hold", unavailable: null, open: true }, ...slow], ({ command }, { signal }) => {
      running.push(command);
      return onceAborted(signal);
    });
    await listed(hub, "arm", 10);
    const clients = new AbortController();
    const post = (command: string) => void fetch(`http://127.0.0.1:${port}/agent/v1/commands/arm.${command}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: clients.signal }).catch(() => {});
    for (let n = 0; n < 8; n++) post("hold");
    await vi.waitFor(() => expect(running).toHaveLength(8));
    for (const { name } of slow) post(name);
    await vi.waitFor(() => expect(running).toHaveLength(17));
    clients.abort();
  });

  it("ends when the app's window goes, and has no time limit", async () => {
    const { hub, port } = await launch();
    const { session, open, close } = splitApp(hub);
    open();
    await listed(hub, "split-tracking", 2);
    const strip = await accessory(port, "strip");
    const mine = strip.request("split-tracking.claim", { paths: ["gains.kp"] });
    await mine.acked;
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try { await vi.advanceTimersByTimeAsync(3_600_000); } finally { vi.useRealTimers(); }
    expect(holders(session)).toEqual({ "gains.kp": "strip" });
    close();
    await expect(mine.done).rejects.toMatchObject({ code: "app_closed" });
    await vi.waitFor(() => expect(holders(session)).toEqual({}));
  });
});

describe("HTTP clients", () => {
  const post = async (port: number, path: string, body: unknown, headers: Record<string, string> = { Origin: "https://anywhere.example" }) => {
    const res = await fetch(`http://127.0.0.1:${port}/agent/v1/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    return { status: res.status, cors: res.headers.get("access-control-allow-origin"), body: await res.json() };
  };

  it("runs commands without a token through the same dispatcher and log", async () => {
    const { hub, port } = await launch();
    const { open } = app(hub);
    open();
    await accessory(port, "strip", [show], () => "shown");
    await listed(hub, "strip");
    await vi.waitFor(() => expect(hub.state().apps).toHaveLength(1));
    expect(await post(port, "instances/hw-1/sessions/manual-control/commands/steer", { argument: target })).toEqual({ status: 200, cors: "*", body: null });
    expect(await post(port, "commands/strip.show", { argument: { seed: 1 } })).toMatchObject({ status: 200, body: "shown" });
    expect(await post(port, "commands/strip.show", { argument: {} })).toMatchObject({ status: 400, body: { error: { code: "invalid_args" } } });
    expect(operations(hub)).toMatchObject([
      { who: "agent", command: "manual-control.steer", status: "done" },
      { who: "agent", command: "strip.show", status: "done" },
      { who: "agent", command: "strip.show", status: "error", code: "invalid_args" },
    ]);
  });

  it("answers wait=ack once the command runs; its operation is then read or cancelled", async () => {
    const { hub, port } = await launch();
    const { session, open } = app(hub);
    const finish: ((value: unknown) => void)[] = [];
    session.command("steer", (_target, ctx) => Promise.race([new Promise(resolve => finish.push(resolve)), onceAborted(ctx!.signal!)]));
    open();
    await listed(hub, "manual-control");
    const operation = async (id: number | string, method = "GET") => {
      const res = await fetch(`http://127.0.0.1:${port}/agent/v1/operations/${id}`, { method });
      return { status: res.status, body: await res.json() };
    };
    const first = await post(port, "commands/manual-control.steer?wait=ack", { argument: target });
    expect(first).toMatchObject({ status: 202, body: { operation: expect.stringMatching(/^[\w-]{22}$/) } });
    expect(await operation(1)).toMatchObject({ status: 404, body: { error: { code: "unknown_operation" } } });
    expect(await operation(first.body.operation)).toEqual({ status: 200, body: { status: "running" } });
    expect(await post(port, "commands/manual-control.steer?wait=ack", { argument: target })).toMatchObject({ status: 429, body: { error: { code: "busy" } } });
    finish[0]("there");
    await vi.waitFor(async () => expect((await operation(first.body.operation)).body).toEqual({ status: "done", value: "there" }));

    const second = await post(port, "instances/hw-1/sessions/manual-control/commands/steer?wait=ack", { argument: target });
    expect(second.body.operation).not.toBe(first.body.operation);
    expect(await operation(second.body.operation, "DELETE")).toMatchObject({ status: 200, body: { status: "error", error: { code: "cancelled" } } });
    expect(await operation(first.body.operation, "DELETE")).toMatchObject({ body: { status: "done" } });
    expect(await post(port, "commands/manual-control.steer?wait=done", { argument: target })).toMatchObject({ status: 400 });
  });

  it("keeps an operation started with the token behind the token", async () => {
    const { server, hub, port } = await launch();
    await accessory(port, "strip", [show], (_call, { signal }) => onceAborted(signal));
    await listed(hub, "strip");
    await server.agent.enable();
    const Authorization = `Bearer ${server.agent.connection()!.token}`;
    const { body } = await post(port, "commands/strip.show?wait=ack", { argument: { seed: 1 } }, { Authorization });
    const operation = async (method: string, headers = {}) =>
      (await fetch(`http://127.0.0.1:${port}/agent/v1/operations/${body.operation}`, { method, headers })).status;
    expect(await operation("GET")).toBe(401);
    expect(await operation("DELETE")).toBe(401);
    expect(hub.log.all().at(-1)).toMatchObject({ status: "acked" });
    expect(await operation("GET", { Authorization })).toBe(200);
    expect(await operation("DELETE", { Authorization })).toBe(200);
  });

  it("keeps the size of a result too large to answer, not the result", async () => {
    const { hub, port } = await launch();
    await accessory(port, "strip", [show], () => "x".repeat(2 * 1024 * 1024));
    await listed(hub, "strip");
    const { body } = await post(port, "commands/strip.show?wait=ack", { argument: { seed: 1 } });
    await vi.waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/agent/v1/operations/${body.operation}`);
      expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { status: "done", too_large: { bytes: expect.any(Number) } } });
    });
  });

  it("answers 504 no_ack when an accessory does not acknowledge", async () => {
    const { hub, port } = await launch();
    await accessory(port, "strip", [show], () => new Promise(() => {}), false);
    await listed(hub, "strip");
    expect(await post(port, "commands/strip.show?wait=ack", { argument: { seed: 1 }, ackMs: 20 })).toMatchObject({ status: 504, body: { error: { code: "no_ack" } } });
  });

  it("reaches a command the session does not list only on the instance route with the token", async () => {
    let agent: AgentRuntime;
    const { server, hub, port } = await launch(operation => agent.request(operation));
    const session = app(hub);
    agent = session.agent;
    session.open();
    await listed(hub, "manual-control");
    const pinned = "instances/hw-1/sessions/manual-control/commands/previewVolts";
    expect(await post(port, "commands/manual-control.previewVolts", { argument: [] })).toMatchObject({ status: 404 });
    expect(await post(port, pinned, { argument: [] }, {})).toMatchObject({ status: 503 });
    await server.agent.enable();
    expect(await post(port, pinned, { argument: [] }, {})).toMatchObject({ status: 401 });
    const Authorization = `Bearer ${server.agent.connection()!.token}`;
    expect(await post(port, pinned, { argument: [] }, { Authorization })).toMatchObject({ status: 200, body: [] });
    expect(await post(port, `${pinned}?wait=ack`, { argument: [] }, { Authorization })).toMatchObject({ status: 400, body: { error: { code: "no_acknowledgement" } } });
    expect(await post(port, pinned, { argument: 3 }, { Authorization })).toMatchObject({ status: 400 });
    expect(operations(hub).at(-2)).toMatchObject({ who: "agent", command: "agent:manual-control.previewVolts", status: "done" });
  });

  it("keeps trusted execution behind the token", async () => {
    const { server, hub, port } = await launch();
    expect(await post(port, "execute/main", { code: "return 1" })).toMatchObject({ status: 503 });
    await server.agent.enable();
    expect(await post(port, "execute/main", { code: "return 1" })).toMatchObject({ status: 403 });
    expect(await post(port, "instances/hw-1/request", { kind: "execute", code: "return 1" })).toMatchObject({ status: 403 });
    expect(hub.log.all()).toEqual([]);
  });
});

describe("call endpoint", () => {
  const invoke = { type: "invoke", id: 1, command: "x" } as const;

  it("refuses an invoke whose id is still running, and answers the running one", async () => {
    const post = vi.fn();
    let finish!: (value: unknown) => void;
    const handler = vi.fn<InvokeHandler>((_call, { ack }) => { ack(); return new Promise(resolve => { finish = resolve; }); });
    const endpoint = new ConnectorEndpoint(post, handler);
    endpoint.receive(invoke);
    expect(post).toHaveBeenLastCalledWith({ type: "ack", id: 1 });
    post.mockClear();
    endpoint.receive(invoke);
    expect(post.mock.calls).toEqual([[{ type: "error", id: null, code: "bad_message", message: "Call 1 is already running." }]]);
    finish("done");
    await vi.waitFor(() => expect(post).toHaveBeenLastCalledWith({ type: "done", id: 1, value: "done" }));
    expect(handler).toHaveBeenCalledOnce();
  });

  function caller() {
    const post = vi.fn();
    return { post, endpoint: new ConnectorEndpoint(post, vi.fn()) };
  }

  it("ignores progress before the ack, a second ack and everything after the completion", async () => {
    const { endpoint } = caller();
    const onAck = vi.fn(), onProgress = vi.fn();
    const done = endpoint.invoke("x", null, { onAck, onProgress });
    endpoint.receive({ type: "progress", id: 1, value: "early" });
    endpoint.receive({ type: "ack", id: 1 });
    endpoint.receive({ type: "ack", id: 1 });
    endpoint.receive({ type: "progress", id: 1, value: "half" });
    endpoint.receive({ type: "done", id: 1, value: "first" });
    endpoint.receive({ type: "done", id: 1, value: "second" });
    endpoint.receive({ type: "error", id: 1, code: "failed", message: "late" });
    endpoint.receive({ type: "progress", id: 1, value: "late" });
    await expect(done).resolves.toBe("first");
    expect(onAck).toHaveBeenCalledOnce();
    expect(onProgress).toHaveBeenCalledExactlyOnceWith("half");
  });

  it("fails a call completed without an ack", async () => {
    const { endpoint } = caller();
    const done = endpoint.invoke("x");
    endpoint.receive({ type: "done", id: 1, value: "v" });
    await expect(done).rejects.toMatchObject({ code: "no_ack" });
  });

  it("settles the two phases of a request apart, and a refusal ends both", async () => {
    const { post, endpoint } = caller();
    const first = endpoint.request("x");
    let done = false;
    void first.done.then(() => { done = true; });
    endpoint.receive({ type: "ack", id: 1 });
    await first.acked;
    expect(done).toBe(false);
    first.cancel();
    expect(post).toHaveBeenLastCalledWith({ type: "cancel", id: 1 });
    endpoint.receive({ type: "done", id: 1, value: 4 });
    await expect(first.done).resolves.toBe(4);
    const refused = endpoint.request("x");
    endpoint.receive({ type: "error", id: 2, code: "busy", message: "Busy." });
    await expect(refused.acked).rejects.toMatchObject({ code: "busy" });
    await expect(refused.done).rejects.toMatchObject({ code: "busy" });
  });

  it("runs nothing once closed", () => {
    const handler = vi.fn();
    const endpoint = new ConnectorEndpoint(vi.fn(), handler);
    endpoint.close(new ConnectorError("peer_gone", "Gone."));
    endpoint.receive(invoke);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("state and log", () => {
  it("is disabled, idle, active while an accessory is connected, and for 10 s after an HTTP request", async () => {
    const { server, hub, port } = await launch();
    expect(hub.state().activity).toBe("disabled");
    hub.setListener({ enabled: true, scope: "local", port, dial: [] }, server.binding, null);
    expect(hub.state()).toMatchObject({ activity: "idle", urls: [`ws://127.0.0.1:${port}/connect`], lastTrafficAt: null });
    const { ws } = await accessory(port, "strip", [show, { name: "clear", unavailable: null }]);
    await listed(hub, "strip", 2);
    expect(hub.state()).toMatchObject({ activity: "active", peers: [{ commands: [{ name: "show", runnable: false }, { name: "clear", runnable: true }] }] });
    ws.close();
    await vi.waitFor(() => expect(hub.state().activity).toBe("idle"));
    vi.useFakeTimers();
    try {
      hub.noteHttp();
      expect(hub.state().activity).toBe("active");
      vi.advanceTimersByTime(10_000);
      expect(hub.state().activity).toBe("idle");
    } finally { vi.useRealTimers(); }
  });

  it("clips long command names, error codes and error messages", () => {
    const log = new OperationLog();
    const long = "x".repeat(1_000_000);
    log.start("agent", long, null).fail(new ConnectorError(long, long));
    const [{ command, error }] = log.all();
    for (const text of [command, error!.code, error!.message]) {
      expect(text).toMatch(/^x{1024}… \(1000000 characters\)$/);
    }
  });

  it("measures a logged value in UTF-8 bytes", () => {
    const log = new OperationLog();
    log.start("agent", "a.b", "é".repeat(3000));
    expect(log.all()[0].args).toEqual({ omittedBytes: 6002 });
  });

  it("bounds the log, omits bulky values and pushes one entry per operation", async () => {
    vi.useFakeTimers();
    try {
      const log = new OperationLog();
      const push = vi.fn();
      const stop = watchLog(log, push);
      const first = log.start("agent", "a.b", { bulk: "x".repeat(5000) });
      first.done(1n);
      vi.advanceTimersByTime(100);
      expect(push).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ seq: 1, status: "done", result: { $bigint: "1" }, args: { omittedBytes: 5011 } })]);
      stop();
      for (let i = 0; i < LOG_CAPACITY; i++) log.start("agent", "a.b", null);
      first.fail(new Error("late"));
      expect(log.all()).toHaveLength(LOG_CAPACITY);
      expect(log.all()[0].seq).toBe(2);
      expect(log.toJsonl().split("\n")).toHaveLength(LOG_CAPACITY + 1);
    } finally { vi.useRealTimers(); }
  });
});
