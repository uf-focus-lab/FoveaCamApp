// Which rate each renderer hook states. spec: docs/spec/orchestration/pipes.md
import { effectScope, nextTick, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import type { PipeHandle, PipeSpec } from "@lib/orchestrator/pipe-contract";

const rate = shallowRef<number | undefined>(60);
const pageShown = shallowRef(true);
vi.mock("@lib/orchestrator/display-rate", () => ({ pageShown, useDisplayRate: () => rate }));
const rings: { shmName: string; events: { frame(w: number, h: number): void; closed(): void }; open: boolean }[] = [];
vi.mock("@lib/surface/client", () => ({ surface: {
  onTrouble: () => {},
  readPort: () => { throw new Error("unused"); },
  openRing(ring: { shmName: string }, events: never) {
    const opened = { shmName: ring.shmName, events, open: true };
    rings.push(opened);
    return { source: rings.length, close: () => { opened.open = false; } };
  },
} }));
vi.mock("@lib/orchestrator/pipe-consumer", () => ({ createPipeConsumer: () => ({ start() {}, stop() {} }) }));

const PICTURE = { width: 4, height: 2, channels: 4, dtype: "U8", bytesPerFrame: 32, ringDepth: 4 };
async function connected(broker: object) {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { foveaBridge: { onOrchestratorDown() {}, connectOrchestrator() {} } }));
  vi.resetModules();
  const { Hub } = await import("@orchestrator/runtime");
  const { pipeSession } = await import("@orchestrator/pipe-session");
  const client = await import("@lib/orchestrator/client");
  const hub = new Hub();
  const { session, sync } = pipeSession({ broker: broker as never });
  hub.add(session);
  const port = { onMessage: undefined as undefined | ((m: { data: unknown }) => void) };
  const renderer = {
    onmessage: null as null | ((event: { data: unknown }) => void), start() {}, close() {},
    postMessage(data: unknown) { queueMicrotask(() => port.onMessage?.({ data })); },
  };
  hub.attach({
    start() {}, close() {},
    on(event: string, listener: (m: { data: unknown }) => void) { if (event === "message") port.onMessage = listener; },
    postMessage(data: unknown) { queueMicrotask(() => renderer.onmessage?.({ data })); },
  } as unknown as Parameters<typeof hub.attach>[0]);
  const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
  return { client, sync, settle, open: () => window.dispatchEvent(Object.assign(new Event("message"), { data: "orchestrator:port", ports: [renderer] })) };
}

it("asks for every frame unless the caller only shows it, and follows the display", async () => {
  const calls: unknown[][] = [];
  const handle = (pipeId: string) => ({ pipeId, epoch: 1, shmName: "x", spec: PICTURE }) as unknown as PipeHandle;
  const broker = {
    list: () => ["a", "b"].map((id) => ({ id, spec: { id, ringDepth: 4 } as PipeSpec, epoch: 1 })),
    advertise: () => 1, drop() {},
    connect: (id: string, hz?: number) => (calls.push(["connect", id, hz]), handle(id)),
    disconnect: (id: string, _epoch?: number, hz?: number) => (calls.push(["disconnect", id, hz]), 0),
  };
  const { client: { usePipeFrame, usePipeView }, settle, open } = await connected(broker);
  const scope = effectScope();
  scope.run(() => { usePipeFrame("a"); usePipeView("b"); });
  open();
  await settle();
  expect(calls).toEqual([["connect", "a", undefined], ["connect", "b", 60]]);
  rate.value = 120;
  await nextTick();
  await settle();
  expect(calls.slice(2)).toEqual([["connect", "b", 120], ["disconnect", "b", 60]]);
  calls.length = 0;
  pageShown.value = false;
  await settle();
  expect(calls).toEqual([["disconnect", "b", 120]]);
  expect(rings.at(-1)!.open).toBe(true);
  pageShown.value = true;
  await settle();
  expect(calls.slice(1)).toEqual([["connect", "b", 120]]);
  const { length } = rings;
  // Hidden again before the broker answers: nothing stays connected.
  for (const shown of [false, true, false]) {
    pageShown.value = shown;
    await nextTick();
  }
  await settle();
  const held = calls.reduce((n, [what]) => n + (what === "connect" ? 1 : -1), 1);
  expect([held, rings.length]).toEqual([0, length]);
  pageShown.value = true;
  await settle();
  calls.length = 0;
  scope.stop();
  await settle();
  expect(calls.map((c) => c.join())).toEqual(["disconnect,a,", "disconnect,b,120"]);
  vi.unstubAllGlobals();
});

it("shows a replaced pipe's picture until its successor has one, and nothing once a pipe is gone", async () => {
  let epoch = 1;
  let listed = true;
  const broker = {
    list: () => (listed ? [{ id: "a", spec: { id: "a", ...PICTURE }, epoch }] : []),
    advertise: () => 1, drop() {},
    connect: () => ({ pipeId: "a", epoch, shmName: `a#${epoch}`, spec: PICTURE }),
    disconnect: () => 0,
  };
  rings.length = 0;
  const { client, sync, settle, open } = await connected(broker);
  const scope = effectScope();
  const view = scope.run(() => client.usePipeView("a"))!;
  open();
  await settle();
  expect(view.value).toBeNull();
  rings[0]!.events.frame(4, 2);
  const first = view.value!;
  expect(first).toMatchObject({ ring: 1, shape: [2, 4], source: { kind: "pipe", id: "a" } });

  epoch = 2;
  rings[0]!.events.closed();
  sync();
  await settle();
  expect(rings.map(({ shmName }) => shmName)).toEqual(["a#1", "a#2"]);
  expect(view.value).toEqual(first);
  rings[1]!.events.frame(4, 2);
  expect(view.value!.ring).toBe(2);
  expect(rings.map(({ open }) => open)).toEqual([false, true]);
  await settle(1100);
  expect(view.value!.ring).toBe(2);

  listed = false;
  sync();
  await settle();
  expect(view.value).toBeNull();
  expect(rings[1]!.open).toBe(false);
  scope.stop();
  vi.unstubAllGlobals();
});
