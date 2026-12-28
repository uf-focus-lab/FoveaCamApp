// Runtime robustness: a throwing channel-close hook, a closed channel, a
// drain that must keep observers, and renderer state writes.

import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { Hub, ServerSession, defineSession } from "@orchestrator/runtime";
import { Channel, cmd, defineContract, topic } from "@lib/orchestrator/protocol";
import type { WindowCaller } from "@lib/orchestrator/instance-messages";
import { createEndpointPair, flush } from "./fake-endpoint";

vi.mock("@orchestrator/diagnostics", async (orig) => ({
  ...(await orig<typeof import("@orchestrator/diagnostics")>()),
  report: vi.fn(),
}));

const contract = defineContract({
  state: { gain: 1 },
  telemetry: { ready: false as boolean },
  frames: [] as const,
  commands: { ping: cmd<void, number>() },
});

class FakePort extends EventEmitter {
  start(): void {}
  postMessage(): void {}
  close(): void {}
}

describe("Hub channel close", () => {
  it("detaches every session even when a close hook throws", () => {
    const hub = new Hub();
    const a = hub.add(new ServerSession("a", contract));
    const b = hub.add(new ServerSession("b", contract));
    const detached: string[] = [];
    for (const s of [a, b]) {
      const detach = s.detach.bind(s);
      s.detach = (ch) => {
        detached.push(s.name);
        detach(ch);
      };
    }
    hub.onChannelClosed(() => {
      throw new Error("unknown pipe id");
    });
    const seen = vi.fn();
    hub.onChannelClosed(seen);
    const port = new FakePort();
    hub.attach(port as never);
    expect(() => port.emit("close")).not.toThrow();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(detached).toEqual(["a", "b"]);
  });
});

describe("Channel close", () => {
  it("rejects requests made after close", async () => {
    const [ep] = createEndpointPair();
    const ch = new Channel(ep);
    ch.close();
    await expect(ch.request("cmd:x:y")).rejects.toThrow("Channel closed");
  });
});

describe("ServerSession drain", () => {
  it("releaseResources idles but keeps its observers", async () => {
    const idle = vi.fn();
    const session = defineSession("s", contract, () => ({ commands: { ping: () => 1 }, idle }));
    const events: unknown[] = [];
    session.observeAgent((e) => events.push(e));
    const [ep1, ep2] = createEndpointPair();
    const server = new Channel(ep1);
    const client = new Channel(ep2);
    const telemetry: unknown[] = [];
    client.on(topic.telemetry("s"), (d) => telemetry.push(d));
    session.subscribe(server);
    session.open();
    session.releaseResources();
    expect(idle).toHaveBeenCalledTimes(1);
    session.telemetry({ ready: true });
    await flush();
    expect(events).toContainEqual({ kind: "telemetry", patch: { ready: true } });
    expect(telemetry).toContainEqual({ ready: true });
    session.open(); // a process has one visit
    session.releaseResources();
    expect(idle).toHaveBeenCalledTimes(1);
  });
});

describe("a window's patch", () => {
  function wired() {
    const watched: number[] = [];
    const session = defineSession("w", contract, () => ({
      commands: { ping: () => 1 },
      watch: {
        gain(v) {
          watched.push(v);
          if (v === 13) throw new Error("watcher failed");
        },
      },
    }));
    const [ep1, ep2] = createEndpointPair();
    const [ep3, ep4] = createEndpointPair();
    const writer = new Channel(ep1);
    const peer = new Channel(ep3);
    session.attach(new Channel(ep2));
    const peerServer = new Channel(ep4);
    session.attach(peerServer);
    session.subscribe(peerServer);
    session.open();
    const echoes: unknown[] = [];
    peer.on(topic.state("w"), (d) => echoes.push(d));
    return { session, writer, watched, echoes };
  }

  it("refuses keys the contract does not declare", async () => {
    const { session, writer, watched } = wired();
    await expect(writer.request(topic.patch("w"), { set: { bogus: 1 } })).rejects.toMatchObject({ code: "invalid" });
    expect(Object.hasOwn(session.state, "bogus")).toBe(false);
    expect(watched).toEqual([]);
  });

  it("still echoes to peers when a watcher throws", async () => {
    const { session, writer, echoes } = wired();
    await flush();
    echoes.length = 0;
    await expect(writer.request(topic.patch("w"), { set: { gain: 13 } })).rejects.toMatchObject({ code: "failed" });
    expect(session.state.gain).toBe(13);
    expect(echoes).toContainEqual({ key: "gain", value: 13 });
  });
});

describe("a window's channel", () => {
  /** A hub with an app, the controller and the pipes, and one window's port. */
  function windowOf(caller: WindowCaller | null) {
    const hub = new Hub();
    const ran: string[] = [], activated: string[] = [];
    const add = (name: string, commands: string[]) => {
      const session = hub.add(new ServerSession<any>(name, defineContract({
        state: { gain: 1 }, telemetry: {}, frames: [] as const, commands: {},
      })));
      for (const command of commands) session.command(command as never, (() => void ran.push(`${name}.${command}`)) as never);
      return session.onActivate(() => activated.push(name));
    };
    const app = add("mirror-link", ["startScan", "saveCapture", "getDecoderInspection"]);
    add("controller", ["formatStore", "enable", "refreshStore"]);
    add("pipes", ["connectPipe"]);
    add("system", ["perfSnapshot"]);
    const [server, client] = createEndpointPair();
    let deliver: (event: { data: unknown }) => void = () => {};
    server.onMessage((data) => deliver({ data }));
    hub.attach({
      start() {}, close() {}, postMessage: (data: unknown) => server.post(data),
      on: (event: string, fn: typeof deliver) => { if (event === "message") deliver = fn; },
    } as never, { caller });
    const channel = new Channel(client);
    const call = (command: string) => channel.request(topic.command(...command.split(".") as [string, string]))
      .then(() => "ok", (error: { code?: string }) => error.code);
    return { hub, app, ran, activated, channel, call };
  }

  it.each<[WindowCaller | null, string[], string[]]>([
    [{ class: "projection" }, ["pipes.connectPipe", "system.perfSnapshot"],
      ["controller.formatStore", "controller.enable", "mirror-link.startScan", "mirror-link.saveCapture"]],
    [{ class: "debug", app: "mirror-link" }, ["pipes.connectPipe", "mirror-link.saveCapture", "mirror-link.getDecoderInspection"],
      ["controller.formatStore", "controller.enable", "mirror-link.startScan"]],
    [{ class: "debug", app: "manual-control" }, ["pipes.connectPipe"], ["mirror-link.saveCapture"]],
    [{ class: "profiler" }, ["system.perfSnapshot"], ["controller.formatStore", "mirror-link.startScan", "pipes.connectPipe"]],
    [{ class: "config" }, ["controller.formatStore", "controller.refreshStore"], ["controller.enable", "mirror-link.startScan"]],
    [{ class: "app", app: "mirror-link" }, ["mirror-link.startScan", "controller.enable", "pipes.connectPipe"], ["controller.formatStore"]],
    [null, [], ["pipes.connectPipe", "system.perfSnapshot"]],
  ])("%j runs its own commands and no others", async (caller, allowed, refused) => {
    const { call, ran } = windowOf(caller);
    for (const command of allowed) expect(await call(command), command).toBe("ok");
    for (const command of refused) expect(await call(command), command).toBe("not_permitted");
    expect(ran).toEqual(allowed);
  });

  it.each<[WindowCaller, boolean]>([
    [{ class: "projection" }, false],
    [{ class: "debug", app: "mirror-link" }, false],
    [{ class: "profiler" }, false],
    [{ class: "config" }, false],
    [{ class: "app", app: "mirror-link" }, true],
  ])("%j observes, and writes and reopens only its own app", async (caller, own) => {
    const { hub, app, channel, activated } = windowOf(caller);
    const seeds: unknown[] = [];
    channel.on(topic.seed("mirror-link", 2), (seed) => seeds.push(seed));
    channel.emit(topic.subscribe, { name: "mirror-link", scope: 2 });
    expect(await channel.request(topic.patch("mirror-link"), { set: { gain: 5 } }).then(() => "ok", ({ code }) => code)).toBe(own ? "ok" : "not_permitted");
    expect([seeds.length, app.state.gain, activated]).toEqual([1, own ? 5 : 1, []]);
    hub.open();
    expect(activated).toEqual(["mirror-link", "controller", "pipes", "system"]);
    app.offerReopen();
    channel.emit(topic.reopen, "mirror-link");
    await flush();
    expect(activated.length).toBe(own ? 5 : 4);
  });

  it("the app's window is told what was reported before it attached", async () => {
    const hub = new Hub();
    hub.reportError("camera", "R is missing");
    const told = (caller: WindowCaller) => {
      const posted: { t?: string; d?: unknown }[] = [];
      hub.attach({ start() {}, close() {}, on() {}, postMessage: (data: object) => posted.push(data) } as never, { caller });
      return posted.filter(({ t }) => t === topic.error).length;
    };
    expect(told({ class: "profiler" })).toBe(0);
    expect(told({ class: "app", app: "mirror-link" })).toBe(1);
    expect(told({ class: "app", app: "mirror-link" })).toBe(0);
  });
});
