// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Every subscriber of a session starts from its current values, however late it
// mounts in its window, against a real session over a real port.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { effectScope, watch } from "vue";
import { Channel, defineContract, topic, type Endpoint, type SessionSubscription } from "@lib/orchestrator/protocol";
import { ServerSession } from "@orchestrator/runtime";

const contract = defineContract({
  state: { gain: 0, pipes: {} as Record<string, number> },
  telemetry: { result: null as { score: number } | null },
  frames: [] as const,
  commands: {},
});
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const { port1, port2 } = new MessageChannel();
let session: ServerSession<typeof contract>;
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
  session = new ServerSession("s", contract);
  const endpoint: Endpoint = {
    post: data => port2.postMessage(data),
    onMessage: cb => { port2.onmessage = e => cb(e.data); },
  };
  const server = new Channel(endpoint);
  session.attach(server);
  server.on(topic.subscribe, ({ passive, scope }: SessionSubscription) => session.subscribeScope(server, passive ?? false, scope));
  server.on(topic.unsubscribe, ({ passive, scope }: SessionSubscription) => session.unsubscribeScope(server, passive ?? false, scope));
  client = await import("@lib/orchestrator/client");
});
afterAll(() => { port1.close(); port2.close(); vi.unstubAllGlobals(); });

const mount = () => {
  const scope = effectScope();
  return { ...scope.run(() => client.useSession(contract, "s"))!, unmount: () => scope.stop() };
};

describe("a session's subscribers", () => {
  it("are each seeded, and a later one does not replay the seed to the others", async () => {
    session.setState("gain", 4);
    session.setState("pipes", { "camera/A": 1 });
    session.telemetry({ result: { score: 0.5 } });
    session.fail("camera missing");

    const first = mount();
    await settle();
    expect(first.state.pipes).toEqual({ "camera/A": 1 });

    let replays = 0;
    watch([() => first.telemetry.result, () => first.state.pipes, () => first.status.error], () => replays++, { flush: "sync" });
    const late = mount();
    await settle();
    expect(late.state.gain).toBe(4);
    expect(late.state.pipes).toEqual({ "camera/A": 1 });
    expect(late.telemetry.result).toEqual({ score: 0.5 });
    expect(late.status.error).toEqual(first.status.error);
    expect(replays).toBe(0);

    session.setState("gain", 5);
    await settle();
    expect([first.state.gain, late.state.gain]).toEqual([5, 5]);
    first.unmount();
    late.unmount();
  });

  it("mounted together are each seeded once", async () => {
    await settle();
    const views = [mount(), mount()];
    const seeds = views.map(() => 0);
    views.forEach((view, i) => watch(() => view.telemetry.result, () => seeds[i]!++, { flush: "sync" }));
    await settle();
    expect(seeds).toEqual([1, 1]);
    views.forEach(view => view.unmount());
  });

  it("keep an edit made before the seed arrived", async () => {
    const view = mount();
    view.state.gain = 9;
    await settle();
    expect(view.state.gain).toBe(9);
    expect(session.state.gain).toBe(9);
    view.unmount();
  });
});
