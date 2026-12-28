// Resource-scoped session lifecycle (A-P1): the drain machinery
// under `defineResourceSession`. Focus is the two bug classes it exists to
// kill — ordered async drain, and stale-async-completion (idle
// while a slow `activate` is still in flight must not leak leases).

import { describe, expect, it } from "vitest";
import {
  defineResourceSession,
  type ResourceScope,
} from "@orchestrator/resource-session";
import { Channel, defineContract, topic, type SessionStatus } from "@lib/orchestrator/protocol";
import { setMotionNodeForTest } from "@orchestrator/motion-node";
import { createEndpointPair, flush } from "./fake-endpoint";

const contract = defineContract({
  state: {},
  telemetry: { ready: false as boolean },
  frames: [] as const,
  commands: {},
});

function makeSession(
  activate: (scope: ResourceScope) => void | false | Promise<void | false>,
  idle?: () => void,
) {
  return defineResourceSession("res", contract, () => ({
    activate: (scope) => activate(scope),
    idle,
    commands: {},
  }));
}

/** A few microtask turns — enough for a fire-and-forget async `activate`. */
async function settle(n = 4): Promise<void> {
  for (let i = 0; i < n; i++) await flush();
}

describe("resource-session lifecycle (A-P1)", () => {
  it("drains registered cleanups LIFO on idle, awaitable via drained()", async () => {
    const cleaned: string[] = [];
    const session = makeSession((scope) => {
      scope.defer(() => cleaned.push("a"));
      scope.defer(() => cleaned.push("b"));
    });
    session.open();
    await settle();
    expect(cleaned).toEqual([]); // nothing torn down while active
    session.releaseResources();
    await session.drained();
    expect(cleaned).toEqual(["b", "a"]); // LIFO
  });

  it("scope.use acquires and auto-releases each resource on drain", async () => {
    const released: number[] = [];
    const session = makeSession(async (scope) => {
      await scope.use(() => Promise.resolve(1), (r) => void released.push(r));
      await scope.use(() => Promise.resolve(2), (r) => void released.push(r));
    });
    session.open();
    await settle();
    session.releaseResources();
    await session.drained();
    expect(released).toEqual([2, 1]);
  });

  it("releases a resource a cancelled (slow) activate acquires — no leak (V5/V10)", async () => {
    const released: string[] = [];
    let openGate!: () => void;
    const gate = new Promise<void>((r) => (openGate = r));
    const session = makeSession(async (scope) => {
      const lease = await scope.use(
        async () => {
          await gate; // slow acquisition
          return "lease";
        },
        (r) => void released.push(r),
      );
      if (!lease) return; // cancelled during acquire → bail, register nothing
      scope.defer(() => released.push("tracker"));
    });
    session.open();
    await settle(); // activate starts, blocks on gate
    session.releaseResources(); // idle BEFORE the lease resolves
    const drained = session.drained(); // covers the in-flight activation
    openGate(); // the slow acquire now completes
    await drained;
    expect(released).toEqual(["lease"]); // released, never installed
    expect(released).not.toContain("tracker"); // bailed after the null lease
  });

  it("another try waits until the opening before it let go", async () => {
    const events: string[] = [];
    let openDrain!: () => void;
    const drainGate = new Promise<void>((r) => (openDrain = r));
    const session = makeSession((scope) => {
      events.push("activate");
      scope.defer(async () => {
        events.push("drain-start");
        await drainGate;
        events.push("drain-end");
      });
    });
    session.open();
    await settle(); // activate #1
    session.offerReopen();
    session.reopen(); // must serialize behind the drain
    await settle();
    expect(events).toEqual(["activate", "drain-start"]); // #2 not yet activated
    openDrain();
    await settle();
    expect(events).toEqual([
      "activate",
      "drain-start",
      "drain-end",
      "activate",
    ]);
  });

  it("runs the optional idle() hook AFTER the scope has fully drained", async () => {
    const order: string[] = [];
    const session = makeSession(
      (scope) => scope.defer(() => order.push("cleanup")),
      () => order.push("idle-hook"),
    );
    session.open();
    await settle();
    session.releaseResources();
    await session.drained();
    expect(order).toEqual(["cleanup", "idle-hook"]);
  });

  it("a throwing activate is caught (drain still works, no unhandled rejection)", async () => {
    const cleaned: string[] = [];
    const session = makeSession((scope) => {
      scope.defer(() => cleaned.push("before-throw"));
      throw new Error("boom");
    });
    session.open();
    await settle();
    session.releaseResources();
    await session.drained();
    expect(cleaned).toEqual(["before-throw"]); // registered cleanup still drained
  });

  it("a failed activation lets go of what it held, keeps its reason, and the next one opens", async () => {
    const held = new Set<string>();
    let fails = true;
    const session = makeSession(async (scope) => {
      await scope.use(() => held.add("camera"), () => void held.delete("camera"));
      if (fails) throw new Error("Camera R is in use");
    });
    const [ep, clientEp] = createEndpointPair();
    const ch = new Channel(ep), status: SessionStatus[] = [];
    new Channel(clientEp).on(topic.status("res"), (next: SessionStatus) => status.push(next));
    session.subscribe(ch);
    session.open();
    await settle();
    expect(held.size).toBe(0);
    expect(status.at(-1)!.error).toContain("Camera R is in use");

    fails = false;
    session.offerReopen();
    session.reopen();
    await settle();
    expect(held).toEqual(new Set(["camera"]));
    expect(status.at(-1)!.error).toBeNull();
  });

  it.each([
    ["gives up", async () => false as const],
    ["throws", async () => { throw new Error("late"); }],
  ])("an opening that %s once the visit ended leaves the mirrors to the close, after the files", async (_how, end) => {
    const log: string[] = [];
    setMotionNodeForTest({ releaseOwner: async () => void log.push("mirrors"), dispose() {} } as never);
    let openGate = () => {}, finish = () => {};
    const gate = new Promise<void>((r) => (openGate = r)), written = new Promise<void>((r) => (finish = r));
    const session = makeSession(async (scope) => {
      scope.defer(async () => { await written; log.push("files"); });
      await gate;
      return end();
    });
    session.open();
    await settle();
    session.releaseResources();
    openGate();
    await settle();
    finish();
    await session.drained();
    setMotionNodeForTest(null);
    expect(log[0]).toBe("files");
    expect(log).toContain("mirrors");
  });

  it("defer after supersession runs the cleanup immediately (no leak window)", async () => {
    const released: string[] = [];
    let openGate!: () => void;
    const gate = new Promise<void>((r) => (openGate = r));
    const session = makeSession(async (scope) => {
      await gate; // still running when the session idles
      // Registered AFTER supersession → must run immediately, not linger.
      scope.defer(() => released.push("late"));
    });
    session.open();
    await settle();
    session.releaseResources();
    const drained = session.drained();
    openGate();
    await drained;
    await settle();
    expect(released).toEqual(["late"]);
  });
});
