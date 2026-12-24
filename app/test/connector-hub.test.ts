import { once } from "node:events";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentContracts } from "@lib/agent/contracts";
import type { AgentOperation } from "@lib/agent/types";
import type { ConnectorHub } from "../electron/connector-hub";
import { UtilityHttpServer } from "../electron/utility-http";
import { ConnectorEndpoint, type InvokeHandler } from "../lib/connector/endpoint";
import { LOG_CAPACITY, OperationLog, watchLog } from "../lib/connector/log";
import { ConnectorError, type CommandList, type ConnectorCommand, type ConnectorMessage } from "../lib/connector/types";
import { Channel } from "../lib/orchestrator/protocol";
import { manualControl } from "../modules/manual-control/contract";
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
async function accessory(port: number, name: string, list: ConnectorCommand[] = [], handler: InvokeHandler = () => null) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`);
  sockets.push(ws);
  await once(ws as unknown as NodeJS.EventEmitter, "open");
  const seen: ConnectorMessage[] = [];
  const lists = new Map<string, CommandList["list"]>();
  const send = (message: unknown) => ws.send(JSON.stringify(message));
  const endpoint = new ConnectorEndpoint(send, handler);
  ws.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data) as ConnectorMessage;
    seen.push(message);
    if (message.type === "commands") lists.set(message.peer, message.list);
    else if (message.type !== "hello" && message.id !== null) endpoint.receive(message as Parameters<typeof endpoint.receive>[0]);
  });
  send({ type: "hello", name, kind: "test" });
  if (list.length) send({ type: "commands", list });
  await vi.waitFor(() => expect(seen.some(m => m.type === "hello" || m.type === "error")).toBe(true));
  return { ws, seen, lists, send, endpoint, invoke: endpoint.invoke.bind(endpoint) };
}

const onceAborted = (signal: AbortSignal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

const listed = (hub: ConnectorHub, provider: string, count = 1) =>
  vi.waitFor(() => expect(hub.dispatcher.lists().find(l => l.peer === provider)?.list).toHaveLength(count));

/** One app process: a real session behind the message channel main uses. */
function app(hub: ConnectorHub) {
  const sessions = new Hub();
  const session = sessions.add(new ServerSession("manual-control", manualControl));
  session.command("steer", async () => {});
  session.command("previewVolts", async () => []);
  session.onExpose(() => ({ steer: null }));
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
    const { seen } = await accessory(port, "mirror-link");
    expect(seen).toMatchObject([{ type: "error", id: null, code: "bad_name" }]);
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
    expect(old.seen.some(m => m.type === "result")).toBe(false);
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
    const invoke = (timeoutMs?: number) => hub.dispatcher.invoke("agent", "strip.show", { seed: 1 }, { timeoutMs });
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
    const pending = caller.invoke("strip.show", { seed: 1 }, { timeoutMs: 40 });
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
    expect(operations(hub)).toEqual([{ who: "manual-control", command: "strip.show", status: "ok", code: undefined }]);
    strip.ws.close();
    await vi.waitFor(() => expect(session.connectors.peers()).toEqual([]));
    expect(changed).toHaveBeenLastCalledWith([]);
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
      { who: "agent", command: "manual-control.steer", status: "ok" },
      { who: "agent", command: "strip.show", status: "ok" },
      { who: "agent", command: "strip.show", status: "error", code: "invalid_args" },
    ]);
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
    expect(await post(port, pinned, { argument: 3 }, { Authorization })).toMatchObject({ status: 400 });
    expect(operations(hub).at(-2)).toMatchObject({ who: "agent", command: "agent:manual-control.previewVolts", status: "ok" });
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
    const handler = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const endpoint = new ConnectorEndpoint(post, handler);
    endpoint.receive(invoke);
    endpoint.receive(invoke);
    expect(post.mock.calls).toEqual([[{ type: "error", id: null, code: "bad_message", message: "Call 1 is already running." }]]);
    finish("done");
    await vi.waitFor(() => expect(post).toHaveBeenLastCalledWith({ type: "result", id: 1, value: "done" }));
    expect(handler).toHaveBeenCalledOnce();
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
    hub.setListener({ enabled: true, scope: "local", port }, server.binding, null);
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

  it("bounds the log, omits bulky values and pushes one entry per operation", async () => {
    vi.useFakeTimers();
    try {
      const log = new OperationLog();
      const push = vi.fn();
      const stop = watchLog(log, push);
      const first = log.start("agent", "a.b", { bulk: "x".repeat(5000) });
      first.done(1n);
      vi.advanceTimersByTime(100);
      expect(push).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ seq: 1, status: "ok", result: { $bigint: "1" }, args: { omittedBytes: 5011 } })]);
      stop();
      for (let i = 0; i < LOG_CAPACITY; i++) log.start("agent", "a.b", null);
      first.fail(new Error("late"));
      expect(log.all()).toHaveLength(LOG_CAPACITY);
      expect(log.all()[0].seq).toBe(2);
      expect(log.toJsonl().split("\n")).toHaveLength(LOG_CAPACITY + 1);
    } finally { vi.useRealTimers(); }
  });
});
