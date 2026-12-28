import { once } from "node:events";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentContracts } from "@lib/agent/contracts";
import type { AgentOperation } from "@lib/agent/types";
import type { ConnectorHub } from "../electron/connector-hub";
import { UtilityHttpServer } from "../electron/utility-http";
import { ConnectorEndpoint, type InvokeHandler } from "../lib/connector/endpoint";
import { type CommandList, type ConnectorCommand, type ConnectorMessage } from "../lib/connector/types";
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
  return { session, agent, link, open: () => (session.subscribe(channel), session.open()), close: () => session.releaseResources() };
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
});

describe("claims", () => {
  const holders = (session: ServerSession<any>) => (session.agentSnapshot() as { status: { claims?: Record<string, string> } }).status.claims;
  const splitApp = (hub: ConnectorHub) => app(hub, new ServerSession("split-tracking", splitTracking));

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

describe("the state", () => {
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
});
