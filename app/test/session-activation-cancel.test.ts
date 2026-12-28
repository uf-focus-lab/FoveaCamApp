// Closing a resource session at every await point of its activation: whatever
// the activation acquired is released before drained() resolves, the scope's
// signal aborts, an abort-driven failure is not surfaced, and the post-drain
// idle runs exactly once.

import { describe, expect, it, vi } from "vitest";
import { defineResourceSession } from "@orchestrator/resource-session";
import { Channel, defineContract, topic, type SessionStatus } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const contract = defineContract({
  state: {},
  telemetry: {},
  frames: [] as const,
  commands: {},
});

const STEPS = ["leaseL", "leaseR", "worker"] as const;

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

async function settle(n = 6): Promise<void> {
  for (let i = 0; i < n; i++) await flush();
}

function harness() {
  const gates = STEPS.map(() => gate());
  const held = new Set<string>();
  const log = { aborted: false, idles: 0, heldAtIdle: -1 };
  const session = defineResourceSession("cancel", contract, () => ({
    async activate(scope) {
      scope.signal.addEventListener("abort", () => (log.aborted = true));
      for (const [i, step] of STEPS.entries()) {
        await Promise.race([
          gates[i]!.promise,
          new Promise<never>((_, reject) =>
            scope.signal.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
        ]);
        held.add(step);
        scope.defer(() => void held.delete(step));
        if (scope.cancelled) return;
      }
    },
    idle() {
      log.idles++;
      log.heldAtIdle = held.size;
    },
    commands: {},
  }));
  const [serverEp, clientEp] = createEndpointPair();
  const server = new Channel(serverEp);
  const client = new Channel(clientEp);
  session.attach(server);
  const status: { last: SessionStatus } = { last: { error: null, progress: null } };
  client.on(topic.status("cancel"), (s: SessionStatus) => (status.last = s));
  return { session, server, gates, held, log, status };
}

describe("activation cancelled at each await", () => {
  it.each(STEPS.map((step, i) => [step, i] as const))(
    "close while waiting on %s releases everything acquired",
    async (_step, pending) => {
      const h = harness();
      h.session.subscribe(h.server);
      h.session.open();
      for (let i = 0; i < pending; i++) h.gates[i]!.open();
      await settle();
      expect(h.held.size).toBe(pending);

      h.session.releaseResources();
      await h.session.drained();

      expect(h.held.size).toBe(0);
      expect(h.log.aborted).toBe(true);
      expect(h.log.idles).toBe(1);
      expect(h.log.heldAtIdle).toBe(0);
      await settle();
      expect(h.status.last.error).toBeNull();
    },
  );

  it("close after a completed activation drains all and still aborts the signal", async () => {
    const h = harness();
    h.session.subscribe(h.server);
    h.session.open();
    for (const g of h.gates) g.open();
    await settle();
    expect(h.held.size).toBe(STEPS.length);

    h.session.releaseResources();
    await h.session.drained();
    expect(h.held.size).toBe(0);
    expect(h.log.aborted).toBe(true);
    expect(h.log.idles).toBe(1);
  });

  it("a resource acquired after close (gate opens late) is released by drained()", async () => {
    const gates = [gate()];
    const held = new Set<string>();
    const session = defineResourceSession("late", contract, () => ({
      async activate(scope) {
        await gates[0]!.promise;
        held.add("lease");
        scope.defer(async () => {
          await settle();
          held.delete("lease");
        });
      },
      commands: {},
    }));
    const ch = new Channel(createEndpointPair()[0]);
    session.subscribe(ch);
    session.open();
    await settle();
    session.releaseResources();
    const drained = session.drained();
    gates[0]!.open();
    await drained;
    expect(held.size).toBe(0);
  });

  it("a throwing cleanup is reported and the rest of the drain still runs", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const order: string[] = [];
    const session = defineResourceSession("throwing", contract, () => ({
      activate(scope) {
        scope.defer(() => void order.push("lease"));
        scope.defer(() => {
          throw new Error("recorder stuck");
        });
      },
      commands: {},
    }));
    const ch = new Channel(createEndpointPair()[0]);
    session.subscribe(ch);
    session.open();
    await settle();
    session.releaseResources();
    await session.drained();
    expect(order).toEqual(["lease"]);
    expect(errors).toHaveBeenCalledWith("[throwing]", expect.stringContaining("recorder stuck"));
    errors.mockRestore();
  });
});
