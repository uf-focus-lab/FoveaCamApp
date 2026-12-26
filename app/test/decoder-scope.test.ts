import { setImmediate as turn } from "node:timers/promises";
import { effectScope } from "vue";
import { describe, expect, it, vi } from "vitest";
import { defineContract } from "@lib/orchestrator/protocol";
import { createDecoderEyePacker, createDecoderEyeMerger, type DecoderEyes } from "@lib/decoder-transport";
import type { RingReadout } from "@lib/ring-code";
import { Hub, ServerSession } from "@orchestrator/runtime";

const name = "mirror-link";
const empty: DecoderEyes = { L: null, R: null };
const contract = defineContract({
  streams: { ring: { packer: createDecoderEyePacker, merger: createDecoderEyeMerger } },
  state: {}, telemetry: { ready: false, ring: empty }, frames: [] as const, commands: {},
});
const partial = defineContract({
  state: {}, telemetry: { ready: false }, frames: [] as const, commands: {},
});

// A window asks for its next result once it has displayed the last, which takes a timer here.
describe("MirrorLink decoder observation scopes", () => {
  it("acknowledges status-first seeds, survives mixed-scope disposal, and drops pending-connect registrations", async () => {
    const windowStub = new EventTarget() as EventTarget & { foveaBridge: unknown };
    windowStub.foveaBridge = { onOrchestratorDown() {}, connectOrchestrator() {} };
    vi.stubGlobal("window", windowStub);
    const { useSession, useSessionStatus } = await import("@lib/orchestrator/client");
    const hub = new Hub();
    const session = hub.add(new ServerSession(name, contract));
    const activate = vi.fn(), idle = vi.fn();
    session.onActivate(activate).onIdle(idle);
    const statusScope = effectScope(), disposedBeforeConnect = effectScope();
    const partialScope = effectScope(), liveScope = effectScope(), passiveScope = effectScope();
    const oldScope = effectScope(), newScope = effectScope();

    const status = statusScope.run(() => useSessionStatus(name))!;
    const disposed = disposedBeforeConnect.run(() => useSession(contract, name))!;
    disposedBeforeConnect.stop();

    const route = new Map<string, (message: { data: unknown }) => void>();
    const renderer = {
      onmessage: null as null | ((event: { data: unknown }) => void),
      start() {}, close() {},
      postMessage(data: unknown) { queueMicrotask(() => route.get("message")?.({ data })); },
    };
    const host = {
      start() {}, close() {},
      on(event: string, listener: (message: { data: unknown }) => void) { route.set(event, listener); },
      postMessage(data: unknown) { queueMicrotask(() => renderer.onmessage?.({ data })); },
    };
    hub.attach(host as unknown as Parameters<Hub["attach"]>[0], { caller: { class: "app", app: "mirror-link" } });
    const message = Object.assign(new Event("message"), { data: "orchestrator:port", ports: [renderer] });
    windowStub.dispatchEvent(message);

    const publish = (seq: number) => {
      const L: RingReadout = { ok: true, circle: null, source: { role: "L", width: 1, height: 1, seq, scanMode: "ring" } };
      session.telemetry({ ready: true, ring: { L, R: null } });
    };
    try {
      await turn();
      expect(activate).not.toHaveBeenCalled();
      publish(1);
      await turn();
      const preview = partialScope.run(() => useSession(partial, name, { passive: true }))!;
      const live = liveScope.run(() => useSession(contract, name))!;
      const passive = passiveScope.run(() => useSession(contract, name, { passive: true }))!;
      await turn();
      expect(activate).toHaveBeenCalledTimes(1);
      expect(live.telemetry.ring.L?.source?.seq).toBe(1);
      liveScope.stop();
      statusScope.stop();
      expect(disposed.telemetry.ring.L).toBeNull();
      await turn();
      expect(idle).toHaveBeenCalledTimes(1);
      publish(2);
      await turn();
      expect(preview.telemetry.ready).toBe(true);
      await vi.waitFor(() => expect(passive.telemetry.ring.L?.source?.seq).toBe(2));
      expect(status.error).toBeNull();
      partialScope.stop();
      publish(3);
      await turn();
      await vi.waitFor(() => expect(passive.telemetry.ring.L?.source?.seq).toBe(3));

      oldScope.run(() => useSession(contract, name));
      await turn();
      expect(activate).toHaveBeenCalledTimes(2);
      session.dispose();
      session.telemetry({ ready: false, ring: empty });
      await turn();
      expect(passive.telemetry.ring.L).toBeNull();
      expect(idle).toHaveBeenCalledTimes(2);
      const reopened = newScope.run(() => useSession(contract, name))!;
      await turn();
      expect(reopened.telemetry.ring.L).toBeNull();
      expect(activate).toHaveBeenCalledTimes(3);
      oldScope.stop();
      await turn();
      expect(idle).toHaveBeenCalledTimes(2);
      newScope.stop();
      await turn();
      expect(idle).toHaveBeenCalledTimes(3);
    } finally {
      for (const scope of [statusScope, partialScope, liveScope, passiveScope, oldScope, newScope]) scope.stop();
      route.get("close")?.({ data: undefined });
      vi.unstubAllGlobals();
    }
  });
});
