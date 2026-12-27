// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A patch names single values: two callers on different fields both keep theirs, and a peer
// that patches from an old revision is told.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, shallowRef } from "vue";
import { Channel, defineContract, topic, type Contract } from "@lib/orchestrator/protocol";
import { namesOneValue, pathsOf, withValue } from "@lib/orchestrator/state-patch";
import { splitTracking } from "@modules/split-tracking/contract";
import { Hub, OPERATOR, ServerSession, undoing } from "@orchestrator/runtime";
import { AgentRuntime } from "@orchestrator/agent-runtime";
import { newestInTurn, usePatched } from "@src/composables/liveInput";
import { createEndpointPair, flush } from "./fake-endpoint";

let session: ServerSession<typeof splitTracking>;
let agent: AgentRuntime;
let window: Channel;
const seen: { key: string; value: unknown }[] = [];
const patch = (set: object, base?: number) => window.request(topic.patch("split-tracking"), { set, base });
const agentPatch = (set: Record<string, unknown>, revision?: number) =>
  agent.request({ kind: "patch-state", session: "split-tracking", patch: set, revision }) as Promise<any>;

beforeEach(() => {
  seen.length = 0;
  const hub = new Hub();
  session = hub.add(new ServerSession("split-tracking", splitTracking));
  agent = new AgentRuntime(hub);
  const [a, b] = createEndpointPair();
  const server = new Channel(a);
  window = new Channel(b);
  window.on(topic.state("split-tracking"), (value) => seen.push(value));
  session.attach(server);
  session.subscribe(server, { passive: true, scope: 1 });
});

describe("a patch", () => {
  it("of one field leaves the fields others set", async () => {
    const { revision } = session.agentSnapshot() as { revision: number };
    await patch({ "gains.kp": 0.7 });
    await agentPatch({ "gains.ki": 0.1 }, revision);
    expect(session.state.gains).toEqual({ kp: 0.7, ki: 0.1, kd: 0 });
  });

  it("from an old revision is refused to a peer, whole and by name, and never to the operator", async () => {
    const { revision } = await agentPatch({ "gains.kp": 0.1 });
    const { rev } = await patch({ "gains.kp": 0.7 }, 0);
    await expect(agentPatch({ "gains.kp": 0.2, "gains.kd": 1 }, revision)).rejects.toMatchObject({
      code: "stale", message: `gains.kp was set by the operator at revision ${rev}, after ${revision}` });
    expect(session.state.gains).toEqual({ kp: 0.7, ki: 0, kd: 0 });
    expect(await agentPatch({ "gains.kp": 0.2 }, rev)).toMatchObject({ set: { "gains.kp": 0.2 } });
  });

  it("is taken while a loop writes state of its own", async () => {
    const { revision } = await agentPatch({ "gains.kp": 0.1 });
    for (let i = 0; i < 5; i++) session.setState("serials", { L: `${i}` });
    expect((await agentPatch({ "gains.kp": 0.2 }, revision)).state.gains.kp).toBe(0.2);
  });

  it("is stale after a window's whole-field write that changed its value, not after another's", async () => {
    const { revision } = await agentPatch({ "gains.kp": 0.1 });
    window.emit(topic.setState("split-tracking"), { key: "gains", value: { kp: 0.1, ki: 2, kd: 0 } });
    await flush();
    await agentPatch({ "gains.kp": 0.2 }, revision);
    await expect(agentPatch({ "gains.ki": 0 }, revision)).rejects.toMatchObject({ code: "stale" });
  });

  it("is stale after a command set its value, by the command's caller, but not after what the session set later", async () => {
    let late = () => {};
    session.command("setTrackerType", async ({ type }) => {
      session.setState("gains", { ...session.state.gains, kp: 0.9 });
      await new Promise<void>((resolve) => (late = resolve));
      session.setState("tracker_type", type);
    });
    const [a, b] = createEndpointPair(), server = new Channel(a), client = new Channel(b);
    session.attach(server);
    const { revision } = await agentPatch({ "gains.kp": 0.1 });
    const done = client.request(topic.command("split-tracking", "setTrackerType"), { type: "kcf" });
    await flush();
    await expect(agentPatch({ "gains.kp": 0.2 }, revision)).rejects.toMatchObject({ code: "stale", message: expect.stringContaining("the operator") });
    late();
    await done;
    await agentPatch({ "gains.ki": 1, tracker_type: "hybrid" }, revision);
  });

  it("is stale after a watcher of the operator's write set its value", async () => {
    session.onState((key) => key === "tracker_type" && session.setState("gains", { ...session.state.gains, kp: 0.9 }));
    const { revision } = await agentPatch({ "gains.kp": 0.1 });
    window.emit(topic.setState("split-tracking"), { key: "tracker_type", value: "kcf" });
    await flush();
    await expect(agentPatch({ "gains.kp": 0.2 }, revision)).rejects.toMatchObject({ code: "stale" });
  });

  it("is told before what its watchers set", async () => {
    const events: any[] = [];
    session.observeAgent((event) => events.push(event));
    session.onState((key) => key === "tracker_type" && session.setState("serials", { L: "1" }));
    await patch({ tracker_type: "kcf" });
    window.emit(topic.setState("split-tracking"), { key: "tracker_type", value: "hybrid" });
    await flush();
    expect(events.map(({ key }) => key)).toEqual(["tracker_type", "serials", "tracker_type", "serials"]);
    expect(events.map(({ revision }) => revision)).toEqual([1, 2, 3, 4]);
  });

  it("that a watcher refuses leaves the state and its watchers as they were", async () => {
    const kp = vi.fn();
    session.onState((key) => key === "gains" && kp(session.state.gains.kp));
    session.onState((key) => {
      if (key === "gains" && session.state.gains.kp > 1) throw new Error("too stiff");
    });
    await expect(patch({ "gains.kp": 5, "tile.w": 99 })).rejects.toMatchObject({ code: "refused", message: "gains.kp, tile.w: too stiff" });
    expect(session.state).toMatchObject({ gains: { kp: 0.5 }, tile: { w: 512 } });
    expect(kp.mock.calls).toEqual([[5], [0.5]]);
    await flush();
    expect(seen).toEqual([]);
  });

  it("of the Agent may give an object whole; each of its values is checked for itself", async () => {
    const { revision } = await agentPatch({ "gains.kp": 0.1 });
    expect(await agentPatch({ gains: { ki: 1 } }, revision)).toMatchObject({ set: { "gains.ki": 1 } });
    await expect(agentPatch({ gains: { kp: 0.5, ki: 0, kd: 0 } }, revision)).rejects.toMatchObject({ code: "stale" });
    await expect(agentPatch({ gains: { ki: 1 } })).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("needs the revision") });
    await expect(patch({ gains: { kp: 1 } })).rejects.toMatchObject({ code: "invalid" });
  });

  it.each([{ gains: {} }, { nothing: 1 }, { "gains.kq": 1 }, { "gains.kp.x": 1 }, { "__proto__.x": 1 }, { "gains.kp": "1" }, { "gains.kp": null }])
  ("that names no single value of its type is invalid: %o", async (set) => {
    await expect(patch(set)).rejects.toMatchObject({ code: "invalid" });
    await expect(agentPatch(set as never)).rejects.toMatchObject({ code: "invalid" });
  });

  it("runs again only what had run: not the watcher that threw, nor those after it", async () => {
    const values: unknown[] = [];
    const before = vi.fn((key: string, { kp }: any) => { values.push([key, kp, undoing()]); if (kp === 0.5) throw new Error("not back either"); });
    const broken = vi.fn(() => { throw new Error("no servo"); }), after = vi.fn();
    session.onState(before).onState(broken).onState(after);
    await expect(patch({ "gains.kp": 1 })).rejects.toMatchObject({ code: "refused", message: "gains.kp: no servo" });
    expect(values).toEqual([["gains", 1, false], ["gains", 0.5, true]]);
    expect(broken).toHaveBeenCalledOnce();
    expect(after).not.toHaveBeenCalled();
    expect(undoing()).toBe(false);
    expect(session.state.gains.kp).toBe(0.5);
  });

  it("answers with what a watcher made of it", async () => {
    session.onState((key) => key === "tracker_type" && session.setState("tracker_type", "hybrid"));
    expect(await patch({ tracker_type: "kcf" })).toMatchObject({ set: { tracker_type: "hybrid" } });
    await flush();
    expect(seen.at(-1)).toMatchObject({ key: "tracker_type", value: "hybrid" });
  });
});

describe("a path the caller did not name", () => {
  const contract = defineContract({
    state: { low: 0, high: 10 }, telemetry: {}, frames: [] as const, commands: {},
    normalise: (next, previous) => next.low === previous.low ? next : { ...next, high: Math.max(next.high, next.low) },
  });
  it("is answered, watched and shown when the session changed it too", () => {
    const pair = new ServerSession("pair", contract), watched = vi.fn();
    pair.onState(watched);
    expect(pair.accept(OPERATOR, { low: 12 })).toEqual({ rev: 1, set: { low: 12, high: 12 } });
    expect(watched.mock.calls).toEqual([["low", 12], ["high", 12]]);
    expect(pair.accept(OPERATOR, { low: 3 })).toEqual({ rev: 2, set: { low: 3 } });
  });
  it("is corrected in the window that wrote it", async () => {
    const pair = new ServerSession("pair", contract), [a, b] = createEndpointPair(), got: unknown[] = [];
    const server = new Channel(a), client = new Channel(b);
    client.on(topic.state("pair"), (value) => got.push(value));
    pair.attach(server);
    pair.subscribe(server, { passive: true, scope: 1 });
    client.emit(topic.setState("pair"), { key: "low", value: 20, edit: 1 });
    await flush();
    expect(got).toEqual([{ key: "high", value: 20 }]);
  });
});

it("paths end at single values: arrays, nulls and empty objects are one", () => {
  const defaults = { a: { b: 1, c: [1, 2] }, d: null, e: {} };
  expect(["a.b", "a.c", "d", "e", "a.optional"].every((path) => namesOneValue(defaults, path))).toBe(true);
  expect(["a", "a.c.0", "d.x", "x", "toString", "__proto__.x"].some((path) => namesOneValue(defaults, path))).toBe(false);
  expect(pathsOf(defaults, { a: { b: 2, c: [3] }, d: { x: 1 } })).toEqual([["a.b", 2], ["a.c", [3]], ["d", { x: 1 }]]);
  const next = withValue(defaults, "a.b", 5);
  expect(next).toEqual({ ...defaults, a: { b: 5, c: [1, 2] } });
  expect(next.a.c).toBe(defaults.a.c);
});

describe("the control of a patched value", () => {
  const open: { value: number; done(): void; fail(): void }[] = [];
  const send = (value: number) => new Promise<unknown>((resolve, reject) =>
    open.push({ value, done: () => resolve(null), fail: () => reject(new Error("no")) }));
  const scope = () => effectScope();
  beforeEach(() => void (open.length = 0));
  afterEach(() => void vi.useRealTimers());

  it("keeps one patch in flight and only the newest waiting", async () => {
    const push = scope().run(() => newestInTurn(send))!;
    for (const value of [1, 2, 3]) void push(value);
    expect(open.map(({ value }) => value)).toEqual([1]);
    open[0]!.done();
    await flush();
    expect(open.map(({ value }) => value)).toEqual([1, 3]);
  });

  it("goes on after a refusal, and sends the waiting value when its view closes", async () => {
    const at = scope(), push = at.run(() => newestInTurn(send))!;
    push(1).catch(() => {});
    void push(2);
    open[0]!.fail();
    await flush();
    expect(open.map(({ value }) => value)).toEqual([1, 2]);
    void push(3);
    at.stop();
    expect(open.map(({ value }) => value)).toEqual([1, 2, 3]);
  });

  it("shows the edit at once, no older value meanwhile, and then what is in force", async () => {
    vi.useFakeTimers();
    const live = shallowRef(0);
    const shown = scope().run(() => usePatched(() => live.value, send))!;
    shown.value = 1;
    shown.value = 2;
    live.value = 1;
    open[0]!.done();
    await vi.advanceTimersByTimeAsync(1);
    expect(shown.value).toBe(2);
    live.value = 1.5; // corrected
    open[1]!.done();
    await vi.advanceTimersByTimeAsync(1);
    await nextTick();
    expect(shown.value).toBe(1.5);
  });
});

const freeze = <T>(value: T): T => (value && typeof value === "object" && Object.values(value).forEach(freeze), Object.freeze(value));
const contracts = Object.values(import.meta.glob<Record<string, unknown>>("../modules/*/contract.ts", { eager: true }))
  .flatMap((module) => Object.values(module)).filter((it): it is Contract => !!(it as Contract | null)?.normalise);

it("normalise changes nothing it was given, and its own answer no further", () => {
  expect(contracts).not.toEqual([]);
  for (const { normalise, state } of contracts) {
    const next = freeze(structuredClone(state)), once = normalise!(next, next);
    expect(normalise!(next, next)).toEqual(once);
    expect(normalise!(freeze(once), next)).toEqual(once);
  }
});
