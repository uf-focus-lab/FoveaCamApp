import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentContracts } from "@lib/agent/contracts";
import type { ConnectorMessage } from "@lib/connector/types";
import { bundle } from "../scripts/connector-client/build.mjs";
import { connect } from "../scripts/connector-client/client";
import { UtilityHttpServer } from "../electron/utility-http";

class FakeSocket {
  static all: FakeSocket[] = [];
  static get last() { return FakeSocket.all.at(-1)!; }
  sent: ConnectorMessage[] = [];
  onopen!: () => void;
  onmessage!: (event: { data: string }) => void;
  onclose!: (event: { code: number }) => void;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.onclose({ code: 1000 }); }
  deliver(message: ConnectorMessage) { this.onmessage({ data: JSON.stringify(message) }); }
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const start = () => connect("ws://hub/connect", { name: "strip", kind: "strip" });
const hello = { type: "hello", name: "strip", kind: "strip" };
const listed = (...names: string[]) =>
  expect.objectContaining({ type: "commands", peer: "strip", list: names.map(name => expect.objectContaining({ name, unavailable: null })) });

describe("connector browser client", () => {
  it("says hello, then lists its commands, again after every reconnect", async () => {
    const client = start();
    client.register({ describe: { handler: () => 1 } });
    FakeSocket.last.onopen();
    expect(FakeSocket.last.sent).toEqual([hello, listed("describe")]);
    client.register({ show: { handler: () => 2 } });
    expect(FakeSocket.last.sent.at(-1)).toEqual(listed("describe", "show"));

    FakeSocket.last.onclose({ code: 1006 });
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.last.onclose({ code: 1006 });
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    FakeSocket.last.onopen();
    expect(FakeSocket.last.sent).toEqual([hello, listed("describe", "show")]);
  });

  it("answers calls and aborts the running one when the connection drops", async () => {
    const client = start();
    let signal: AbortSignal | undefined;
    client.register({
      add: { handler: ({ a, b }, { progress }) => { progress("half"); return a + b; } },
      wait: { handler: (_args, context) => { signal = context.signal; return new Promise(() => {}); } },
    });
    const socket = FakeSocket.last;
    socket.onopen();
    socket.deliver({ type: "invoke", id: 7, command: "add", args: { a: 1, b: 2 } });
    socket.deliver({ type: "invoke", id: 8, command: "gone" });
    socket.deliver({ type: "invoke", id: 9, command: "wait" });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent.slice(2).sort((a, b) => Number("id" in a && a.id) - Number("id" in b && b.id))).toEqual([
      { type: "ack", id: 7 },
      { type: "progress", id: 7, value: "half" },
      { type: "done", id: 7, value: 3 },
      expect.objectContaining({ type: "error", id: 8, code: "unknown_command" }),
      { type: "ack", id: 9 },
    ]);
    socket.onclose({ code: 1006 });
    expect(signal!.aborted).toBe(true);
  });

  it("invokes with progress, and fails open calls when the hub leaves", async () => {
    const client = start();
    await expect(client.invoke("mirror-link.capture")).rejects.toMatchObject({ code: "peer_gone" });
    FakeSocket.last.onopen();
    const onProgress = vi.fn();
    const done = client.invoke("mirror-link.capture", { n: 1 }, { onProgress, ackMs: 50, doneMs: 0 });
    expect(FakeSocket.last.sent.at(-1)).toEqual({ type: "invoke", id: 1, command: "mirror-link.capture", args: { n: 1 }, ackMs: 50, doneMs: 0 });
    FakeSocket.last.deliver({ type: "ack", id: 1 });
    FakeSocket.last.deliver({ type: "progress", id: 1, value: 0.5 });
    FakeSocket.last.deliver({ type: "done", id: 1, value: "ok" });
    await expect(done).resolves.toBe("ok");
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(0.5);
    const lost = client.invoke("mirror-link.capture");
    FakeSocket.last.onclose({ code: 1006 });
    await expect(lost).rejects.toMatchObject({ code: "peer_gone" });
  });

  it("lets a page act between acknowledgement and completion", async () => {
    const client = start();
    await expect(client.request("mirror-link.capture").acked).rejects.toMatchObject({ code: "peer_gone" });
    FakeSocket.last.onopen();
    const steps: string[] = [];
    const call = client.request("mirror-link.capture");
    void call.acked.then(() => steps.push("acked"));
    void call.done.then(() => steps.push("done"));
    FakeSocket.last.deliver({ type: "ack", id: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(steps).toEqual(["acked"]);
    FakeSocket.last.deliver({ type: "done", id: 1, value: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(steps).toEqual(["acked", "done"]);
  });

  it("follows other providers' commands", () => {
    const client = start();
    const seen = vi.fn();
    client.on("commands", peers => seen(peers.map(({ peer }) => peer)));
    FakeSocket.last.onopen();
    const list = [{ name: "capture", unavailable: null }];
    FakeSocket.last.deliver({ type: "commands", peer: "mirror-link", list });
    FakeSocket.last.deliver({ type: "commands", peer: "platform", list });
    FakeSocket.last.deliver({ type: "commands", peer: "mirror-link", list: [] });
    expect(seen.mock.calls.map(([peers]) => peers)).toEqual([["mirror-link"], ["mirror-link", "platform"], ["platform"]]);
  });

  it("stays closed after close() or after another client takes its name", async () => {
    start().close();
    const replaced = vi.fn();
    start().on("close", replaced);
    FakeSocket.last.onopen();
    FakeSocket.last.onclose({ code: 4000 });
    expect(replaced).toHaveBeenCalledWith({ replaced: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it("reaches another accessory through the real hub", async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    agentContracts(); // The hub's first hello waits for this slow import.
    const server = new UtilityHttpServer({ apps: () => [], instances: () => [], request: async () => null });
    await server.listen({ port: 0, lan: false });
    const url = `ws://127.0.0.1:${server.binding!.port}/connect`;
    const platform = connect(url, { name: "platform", kind: "platform" });
    const strip = connect(url, { name: "strip", kind: "strip" });
    try {
      platform.register({ moveTo: { handler: ({ pan }, { progress }) => { progress(pan / 2); return pan; } } });
      await vi.waitFor(() => expect(strip.peers).toMatchObject([{ peer: "platform", list: [{ name: "moveTo" }] }]));
      const onProgress = vi.fn();
      await expect(strip.invoke("platform.moveTo", { pan: 10 }, { onProgress })).resolves.toBe(10);
      expect(onProgress).toHaveBeenCalledExactlyOnceWith(5);
    } finally {
      platform.close();
      strip.close();
      await server.stop();
    }
  });

  it("ships a bundle built from the current source", async () => {
    vi.useRealTimers();
    expect(readFileSync(new URL("../scripts/connector-client/connector-client.js", import.meta.url), "utf8")).toBe(await bundle());
  });
});
