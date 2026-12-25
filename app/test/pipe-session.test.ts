// The pipe broker session — advertises specs into state and brokers
// connect/disconnect to core.Pipe (a fake broker here; native is proven by
// core/test/09-pipe.ts). Driven over a real Channel pair.

import { describe, expect, it, vi } from "vitest";
import { Channel, topic } from "@lib/orchestrator/protocol";
import {
  leasePipe,
  NO_RING,
  pipeSession,
  type FoveaBrickSeam,
  type PipeBroker,
} from "@orchestrator/pipe-session";
import type { PipeSpec, PipeHandle } from "@lib/orchestrator/pipe-contract";
import { createEndpointPair, flush } from "./fake-endpoint";

function spec(id: string): PipeSpec {
  return {
    id,
    pixelFormat: "Mono8",
    dtype: "U8",
    width: 4,
    height: 4,
    channels: 1,
    stride: 4,
    bytesPerFrame: 16,
    ringDepth: 3,
  };
}

function fakeBroker() {
  const consumers = new Map<string, number>();
  const epochs = new Map<string, number>();
  const live = new Map<string, PipeSpec>();
  const advertise = (s: PipeSpec): void => {
    live.set(s.id, s);
    consumers.set(s.id, 0);
    epochs.set(s.id, (epochs.get(s.id) ?? 0) + 1);
  };
  const drop = (id: string): void => {
    live.delete(id);
    consumers.delete(id);
  };
  const broker: PipeBroker = {
    list: () => [...live].map(([id, spec]) => ({ id, spec, epoch: epochs.get(id)! })),
    connect: vi.fn((id: string): PipeHandle => {
      consumers.set(id, (consumers.get(id) ?? 0) + 1);
      return {
        pipeId: id,
        shmName: `/fv.p.${id}.g${epochs.get(id) ?? 1}`,
        spec: spec(id),
        ringDepth: 3,
        epoch: epochs.get(id) ?? 1,
        headerLayout: { layoutVersion: 4, magic: "FVSHMRG" },
      };
    }),
    disconnect: vi.fn((id: string, epoch?: number) => {
      if (!consumers.has(id) || (epoch !== undefined && epoch !== epochs.get(id))) return 0;
      const n = Math.max(0, (consumers.get(id) ?? 0) - 1);
      consumers.set(id, n);
      return n;
    }),
  };
  return { broker, consumers, epochs, advertise, drop };
}

function harness(specs: PipeSpec[]) {
  const { broker, consumers, epochs, advertise, drop } = fakeBroker();
  specs.forEach(advertise);
  const { session, sync } = pipeSession({ broker });
  const [serverEp, clientEp] = createEndpointPair();
  const server = new Channel(serverEp);
  const client = new Channel(clientEp);
  session.attach(server);
  session.subscribe(server);

  let pipesState: Record<string, { spec: PipeSpec; epoch: number }> = {};
  client.on(topic.state("pipes"), (patch: { key: string; value: never }) => {
    if (patch.key === "pipes") pipesState = patch.value;
  });

  return {
    call: <T = unknown>(cmd: string, arg?: unknown) =>
      client.request<T>(topic.command("pipes", cmd), arg),
    pipes: () => pipesState,
    consumers,
    epochs,
    advertise: (s: PipeSpec) => (advertise(s), sync()),
    unadvertise: (id: string) => (drop(id), sync()),
  };
}

describe("pipe session", () => {
  it("advertises its specs into the discovery Record on build", async () => {
    const h = harness([spec("preview:L"), spec("preview:R")]);
    await flush();
    expect(Object.keys(h.pipes()).sort()).toEqual(["preview:L", "preview:R"]);
    expect(h.pipes()["preview:L"].epoch).toBe(1);
  });

  it("dynamic advertise/unadvertise updates the discovery Record (C-20 churn)", async () => {
    const h = harness([]);
    await flush();
    expect(h.pipes()).toEqual({});
    h.advertise(spec("fovea:s:1"));
    await flush();
    expect(Object.keys(h.pipes())).toEqual(["fovea:s:1"]);
    expect(h.pipes()["fovea:s:1"].epoch).toBe(1);
    h.unadvertise("fovea:s:1");
    await flush();
    expect(h.pipes()).toEqual({}); // vanished from discovery
    // Reuse the id → epoch bumps (reuse-safe identity).
    h.advertise(spec("fovea:s:1"));
    await flush();
    expect(h.pipes()["fovea:s:1"].epoch).toBe(2);
  });

  it("publishes only pipes with a ring, and only when they change", async () => {
    const h = harness([spec("a"), { ...spec("tapped"), ringDepth: 0, maxWidth: 0 }]);
    await flush();
    expect(Object.keys(h.pipes())).toEqual(["a"]);
    const before = h.pipes();
    h.advertise({ ...spec("also-tapped"), ringDepth: 0 });
    await flush();
    expect(h.pipes()).toBe(before);
  });

  it("connectPipe brokers to core.Pipe.connect and returns the handle", async () => {
    const h = harness([spec("preview:L")]);
    const handle = await h.call<PipeHandle>("connectPipe", { pipeId: "preview:L" });
    expect(handle.shmName).toBe("/fv.p.preview:L.g1");
    expect(handle.headerLayout.layoutVersion).toBe(4);
    expect(handle.epoch).toBe(1);
    expect(h.consumers.get("preview:L")).toBe(1);
  });

  it("disconnectPipe decrements the publisher consumer refcount", async () => {
    const h = harness([spec("preview:L")]);
    await h.call("connectPipe", { pipeId: "preview:L" });
    await h.call("connectPipe", { pipeId: "preview:L" });
    expect(h.consumers.get("preview:L")).toBe(2);
    await h.call("disconnectPipe", { pipeId: "preview:L", epoch: 1 });
    expect(h.consumers.get("preview:L")).toBe(1);
  });

  it("a lease releases its own epoch exactly once", () => {
    const { broker, consumers, advertise } = fakeBroker();
    advertise(spec("preview:L"));
    const lease = leasePipe(broker, "preview:L");
    expect(lease.handle.epoch).toBe(1);
    lease.release();
    lease.release();
    expect(broker.disconnect).toHaveBeenCalledTimes(1);
    expect(broker.disconnect).toHaveBeenCalledWith("preview:L", 1, undefined);
    expect(consumers.get("preview:L")).toBe(0);
  });

  it("a lease releases the rate it connected with", () => {
    const { broker, advertise } = fakeBroker();
    advertise(spec("preview:L"));
    leasePipe(broker, "preview:L", NO_RING).release();
    expect(broker.connect).toHaveBeenCalledWith("preview:L", NO_RING);
    expect(broker.disconnect).toHaveBeenCalledWith("preview:L", 1, NO_RING);
  });

  it("rejects an unknown pipeId instead of brokering it", async () => {
    const h = harness([spec("preview:L")]);
    await expect(h.call("connectPipe", { pipeId: "nope" })).rejects.toThrow(
      /unknown pipeId/,
    );
  });


});

// --- connect-refcount reconciliation ---------------------------------------

describe("pipe session connect-ledger reconciliation", () => {
  function ledgerHarness() {
    const { broker, consumers, advertise, drop } = fakeBroker();
    advertise(spec("camera/1/convert"));
    let fireChannelClosed: ((ch: Channel) => void) | null = null;
    const { session, sync } = pipeSession({
      broker,
      onChannelClosed: (fn) => {
        fireChannelClosed = fn;
        return () => {};
      },
    });
    const [serverEp, clientEp] = createEndpointPair();
    const server = new Channel(serverEp);
    const client = new Channel(clientEp);
    session.attach(server);
    session.subscribe(server);
    const call = <T = unknown>(cmd: string, arg?: unknown) =>
      client.request<T>(topic.command("pipes", cmd), arg);
    const [peerServerEp, peerClientEp] = createEndpointPair();
    const peerServer = new Channel(peerServerEp);
    const peerClient = new Channel(peerClientEp);
    session.attach(peerServer);
    const peerCall = <T = unknown>(cmd: string, arg?: unknown) =>
      peerClient.request<T>(topic.command("pipes", cmd), arg);
    return {
      broker,
      consumers,
      server,
      call,
      peerCall,
      advertise: (s: PipeSpec) => (advertise(s), sync()),
      unadvertise: (id: string) => (drop(id), sync()),
      close: () => fireChannelClosed!(server),
    };
  }

  it("a late disconnect for a retired epoch keeps the new epoch's consumers", async () => {
    const h = ledgerHarness();
    await h.call("connectPipe", { pipeId: "camera/1/convert" });
    h.unadvertise("camera/1/convert");
    h.advertise(spec("camera/1/convert"));
    await h.peerCall("connectPipe", { pipeId: "camera/1/convert" });
    await h.call("disconnectPipe", { pipeId: "camera/1/convert", epoch: 1 });
    expect(h.consumers.get("camera/1/convert")).toBe(1);
    h.close();
    expect(h.consumers.get("camera/1/convert")).toBe(1);
  });

  it("closing a channel that still holds a retired pipe leaves its successor alone", async () => {
    const h = ledgerHarness();
    await h.call("connectPipe", { pipeId: "camera/1/convert" });
    h.unadvertise("camera/1/convert");
    h.advertise(spec("camera/1/convert"));
    await h.peerCall("connectPipe", { pipeId: "camera/1/convert" });
    expect(() => h.close()).not.toThrow();
    expect(h.consumers.get("camera/1/convert")).toBe(1);
  });

  it("reconciles leaked connect refcounts when the channel closes (reload/crash)", async () => {
    const h = ledgerHarness();
    // Two connects, no balancing disconnect — the renderer reloaded / crashed
    // before `usePipeFrame` teardown ran.
    await h.call("connectPipe", { pipeId: "camera/1/convert" });
    await h.call("connectPipe", { pipeId: "camera/1/convert" });
    expect(h.consumers.get("camera/1/convert")).toBe(2);
    // Channel close (reload/crash/window-close) → both leaked connects undone,
    // so the consumer gate parks instead of wedging ON forever.
    h.close();
    expect(h.consumers.get("camera/1/convert")).toBe(0);
  });

  it("closes and disconnects by the rate each connect stated", async () => {
    const h = ledgerHarness(), pipeId = "camera/1/convert";
    for (const maxHz of [60, 120, undefined]) await h.call("connectPipe", { pipeId, maxHz });
    await h.call("disconnectPipe", { pipeId, epoch: 1, maxHz: 30 });
    expect(h.broker.disconnect).not.toHaveBeenCalled();
    await h.call("disconnectPipe", { pipeId, epoch: 1, maxHz: 120 });
    h.close();
    expect(vi.mocked(h.broker.disconnect).mock.calls).toEqual([
      [pipeId, 1, 120], [pipeId, 1, 60], [pipeId, 1, undefined],
    ]);
  });

  it("a double disconnect never over-decrements another window's refcount", async () => {
    const h = ledgerHarness();
    await h.call("connectPipe", { pipeId: "camera/1/convert" });
    await h.call("connectPipe", { pipeId: "camera/1/convert" });
    await h.call("disconnectPipe", { pipeId: "camera/1/convert", epoch: 1 });
    await h.call("disconnectPipe", { pipeId: "camera/1/convert", epoch: 1 });
    expect(h.consumers.get("camera/1/convert")).toBe(0);
    // A third (buggy/duplicate) disconnect is an idempotent no-op — the native
    // refcount stays put (it would otherwise steal a peer window's consumer).
    await h.call("disconnectPipe", { pipeId: "camera/1/convert", epoch: 1 });
    expect(h.consumers.get("camera/1/convert")).toBe(0);
    // Nothing left to reconcile on close.
    h.close();
    expect(h.consumers.get("camera/1/convert")).toBe(0);
  });
});
