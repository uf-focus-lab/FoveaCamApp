// Runtime robustness: a throwing channel-close hook, a closed channel, a
// drain that must keep observers, and renderer state writes.

import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { Hub, ServerSession, defineSession } from "@orchestrator/runtime";
import { Channel, cmd, defineContract, topic } from "@lib/orchestrator/protocol";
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
  it("releaseResources idles but keeps agent and passive observers", async () => {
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
    session.releaseResources();
    expect(idle).toHaveBeenCalledTimes(1);
    session.telemetry({ ready: true });
    await flush();
    expect(events).toContainEqual({ kind: "telemetry", patch: { ready: true } });
    expect(telemetry).toContainEqual({ ready: true });
    session.subscribe(server);
    session.releaseResources();
    expect(idle).toHaveBeenCalledTimes(2);
  });
});

describe("renderer setState", () => {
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
    const echoes: unknown[] = [];
    peer.on(topic.state("w"), (d) => echoes.push(d));
    return { session, writer, watched, echoes };
  }

  it("ignores keys the contract does not declare", async () => {
    const { session, writer, watched } = wired();
    writer.emit(topic.setState("w"), { key: "bogus", value: 1 });
    await flush();
    expect(Object.hasOwn(session.state, "bogus")).toBe(false);
    expect(watched).toEqual([]);
  });

  it("still echoes to peers when a watcher throws", async () => {
    const { session, writer, echoes } = wired();
    await flush();
    echoes.length = 0;
    writer.emit(topic.setState("w"), { key: "gain", value: 13 });
    await flush();
    await flush();
    expect(session.state.gain).toBe(13);
    expect(echoes).toContainEqual({ key: "gain", value: 13 });
  });
});
