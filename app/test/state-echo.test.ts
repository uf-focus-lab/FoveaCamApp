// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The session client's optimistic state against a real session over a real port.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { Channel, cmd, defineContract, topic, type Endpoint } from "@lib/orchestrator/protocol";
import { ControlMeter, approximateBytes } from "@lib/orchestrator/control-meter";
import { ServerSession } from "@orchestrator/runtime";

const contract = defineContract({
  state: { gain: 0 }, telemetry: { level: 0 }, frames: [] as const, commands: { hold: cmd<void, number>() },
});
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const { port1, port2 } = new MessageChannel();
const meter = new ControlMeter();
let session: ServerSession<typeof contract>;
let server: Channel;
let client: typeof import("@lib/orchestrator/client");

beforeAll(async () => {
  const listeners = new Set<(event: unknown) => void>();
  vi.stubGlobal("window", {
    addEventListener: (_: string, fn: (event: unknown) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (event: unknown) => void) => listeners.delete(fn),
    foveaBridge: {
      onOrchestratorDown: () => {},
      connectOrchestrator: () => { for (const fn of [...listeners]) fn({ data: "orchestrator:port", ports: [port1] }); },
    },
  });
  session = new ServerSession("s", contract).command("hold", async () => session.state.gain);
  const endpoint: Endpoint = {
    post: data => port2.postMessage(data),
    onMessage: cb => { port2.onmessage = e => cb(e.data); },
  };
  server = new Channel(endpoint, meter);
  session.attach(server);
  server.on(topic.subscribe, () => session.subscribe(server));
  client = await import("@lib/orchestrator/client");
});
afterAll(() => { port1.close(); port2.close(); vi.unstubAllGlobals(); });

describe("state echoes", () => {
  let { state, call } = {} as import("@lib/orchestrator/client").Session<typeof contract>;
  beforeAll(() => { ({ state, call } = effectScope().run(() => client.useSession(contract, "s"))!); });

  it("drop a value older than the newest local edit and keep a correction of it", async () => {
    await settle();
    session.setState("gain", 1);
    await settle();
    expect(state.gain).toBe(1);

    // The session corrects each write; the correction of the first one meets a newer edit.
    session.onState((key, value) => session.setState("gain", Math.min(value, 10)));
    state.gain = 4;
    session.setState("gain", 2);
    state.gain = 30;
    await vi.waitFor(() => expect(state.gain).not.toBe(30));
    expect(session.state.gain).toBe(10);
    expect(state.gain).toBe(10);

    state.gain = 6;
    session.setState("gain", 3);
    expect(state.gain).toBe(6);
    await settle();
    expect(state.gain).toBe(6);
  });

  it("a refused value gives way to the session's", async () => {
    session.onAdmit((next) => { if (typeof next.gain !== "number") throw new Error("no number"); return next; });
    state.gain = "" as never;
    expect(state.gain).toBe("");
    await vi.waitFor(() => expect(state.gain).toBe(6));
    expect(session.state.gain).toBe(6);
  });

  it("a command finds every value set before it", async () => {
    for (const gain of [7, 8, 9]) state.gain = gain;
    expect(await call("hold")).toBe(9);
  });
});

describe("control meter", () => {
  it("counts what crossed the port per topic and direction", () => {
    const { in: received, out: sent } = meter.snapshot();
    expect(received["patch:s"]!.messages).toBeGreaterThanOrEqual(3);
    expect(sent["st:s"]!.messages).toBeGreaterThan(0);
    expect(sent["st:s"]!.bytes).toBeGreaterThan(0);
  });

  it("rates cover the last whole seconds", () => {
    let now = 0;
    const m = new ControlMeter(() => now);
    for (; now < 10_000; now += 20) m.record("in", "cmd:x:steer", { x: 1, y: 2 });
    const { messages, messagesPerSec, bytesPerSec } = m.snapshot().in["cmd:x:steer"]!;
    expect({ messages, messagesPerSec, bytesPerSec }).toEqual({ messages: 500, messagesPerSec: 50, bytesPerSec: 50 * 18 });
    now += 60_000;
    expect(m.snapshot().in["cmd:x:steer"]!.messagesPerSec).toBe(0);
  });

  it("sizes buffers by their length", () => {
    expect(approximateBytes({ data: new Uint8Array(100), ok: true, n: null })).toBe(107 + 1);
  });
});
