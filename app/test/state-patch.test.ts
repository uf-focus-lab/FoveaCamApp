// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A patch names single values: two callers on different fields both keep theirs, and a peer
// that patches from an old revision is told.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, shallowRef } from "vue";
import { Channel, defineContract, topic, type Contract } from "@lib/orchestrator/protocol";
import { namesOneValue, pathsOf, withValue } from "@lib/orchestrator/state-patch";
import { mirrorLink } from "@modules/mirror-link/contract";
import { splitTracking } from "@modules/split-tracking/contract";
import type { Caller } from "../lib/connector/types";
import { callerOf, Hub, OPERATOR, ServerSession } from "@orchestrator/runtime";
import { AgentRuntime } from "@orchestrator/agent-runtime";
import { newestInTurn, usePatched } from "@src/composables/liveInput";
import { createEndpointPair, flush } from "./fake-endpoint";

let session: ServerSession<typeof splitTracking>;
let agent: AgentRuntime;
let window: Channel;
const seen: { key: string; value: unknown }[] = [];
const patch = (set: object, base?: number) => window.request(topic.patch("split-tracking"), { set, base });
const now = () => (session.agentSnapshot() as { revision: number }).revision;
const agentPatch = (set: Record<string, unknown>, revision = now()) =>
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
  session.subscribe(server, 1);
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
    session.command("setTrackerType", async ({ type }, ctx) => {
      session.setState("gains", { ...session.state.gains, kp: 0.9 }, callerOf(ctx));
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
    session.onState((key, _value, by) => key === "tracker_type" && session.setState("gains", { ...session.state.gains, kp: 0.9 }, by));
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

  it.each([undefined, null, "0", "abc", NaN, -1, 0.5, Infinity])("of a peer or the Agent needs a revision, not %s", async (base) => {
    const refusal = { code: "invalid", message: expect.stringContaining("needs the revision") };
    await expect(agent.request({ kind: "patch-state", session: "split-tracking", patch: { "gains.ki": 1 }, revision: base as number })).rejects.toMatchObject(refusal);
    await expect((async () => session.invokeCommand("patch", { set: { "gains.ki": 1 }, base }, { by: peer("strip") }))()).rejects.toMatchObject(refusal);
    expect(session.state.gains.ki).toBe(0);
  });

  it("of the Agent may give an object whole; each of its values is checked for itself", async () => {
    const { revision } = await agentPatch({ "gains.kp": 0.1 });
    expect(await agentPatch({ gains: { ki: 1 } }, revision)).toMatchObject({ set: { "gains.ki": 1 } });
    await expect(agentPatch({ gains: { kp: 0.5, ki: 0, kd: 0 } }, revision)).rejects.toMatchObject({ code: "stale" });
    await expect(patch({ gains: { kp: 1 } })).rejects.toMatchObject({ code: "invalid" });
  });

  it.each([{ gains: {} }, { nothing: 1 }, { "gains.kq": 1 }, { "gains.kp.x": 1 }, { "__proto__.x": 1 }, { "gains.kp": "1" }, { "gains.kp": null }])
  ("that names no single value of its type is invalid: %o", async (set) => {
    await expect(patch(set)).rejects.toMatchObject({ code: "invalid" });
    await expect(agentPatch(set as never)).rejects.toMatchObject({ code: "invalid" });
  });

  it("whose watcher threw is in force, says so, and runs no later watcher", async () => {
    const before = vi.fn(), after = vi.fn();
    session.onState(before).onState(() => { throw new Error("no servo"); }).onState(after);
    await expect(patch({ "gains.kp": 1 })).rejects.toMatchObject({ code: "failed", message: "gains.kp: no servo" });
    expect([session.state.gains.kp, before.mock.calls.length, after.mock.calls.length]).toEqual([1, 1, 0]);
    expect(seen).toEqual([{ key: "gains", value: { kp: 1, ki: 0, kd: 0 } }]);
    expect(session.lastSet("gains.kp")).toBe(now());
  });

  it("is judged in order: its paths, its revision, the session's limits, then who claimed what", async () => {
    const admit = vi.fn((next: typeof session.state) => { if (next.gains.kp > 1) throw new Error("too stiff"); return next; }), ran = vi.fn();
    session.onAdmit(admit).onState(ran);
    const strip = new AbortController();
    void (session.invokeCommand("claim", { paths: ["gains.kp"] }, { by: peer("strip"), signal: strip.signal, progress() {} }) as Promise<unknown>).catch(() => {});
    await flush();
    const old = now();
    await patch({ "gains.ki": 1 });
    admit.mockClear();
    ran.mockClear();
    const told = seen.length, rev = now();
    await expect(agentPatch({ "gains.ki": 2, "gains.kp": 5, nothing: 1 }, old)).rejects.toMatchObject({ code: "invalid" });
    await expect(agentPatch({ "gains.ki": 2, "gains.kp": 5 }, old)).rejects.toMatchObject({ code: "stale" });
    expect(admit).not.toHaveBeenCalled();
    await expect(agentPatch({ "gains.ki": 2, "gains.kp": 5 })).rejects.toMatchObject({ code: "refused", message: "gains.ki, gains.kp: too stiff" });
    await expect(agentPatch({ "gains.ki": 2, "gains.kp": 0.9 })).rejects.toMatchObject({ code: "refused", message: "gains.kp is controlled by strip" });
    expect([session.state.gains, now(), seen.length, ran.mock.calls.length]).toEqual([{ kp: 0.5, ki: 1, kd: 0 }, rev, told, 0]);
    strip.abort();
  });

  it("goes in force as the session admits it, also from a whole-field write", async () => {
    session.onAdmit((next) => next.gains.kp > 1 ? { ...next, gains: { ...next.gains, kp: 1 } } : next);
    expect(await patch({ "gains.kp": 5 })).toMatchObject({ set: { "gains.kp": 1 } });
    window.emit(topic.setState("split-tracking"), { key: "gains", value: { kp: 7, ki: 2, kd: 0 }, edit: 3 });
    await flush();
    expect(seen.at(-1)).toEqual({ key: "gains", value: { kp: 1, ki: 2, kd: 0 }, edit: 3 });
  });

  it("answers a revision its caller can go on from, though a watcher set the value again", async () => {
    session.onState((_key, _value, by) => session.state.gains.kp > 1 && session.setState("gains", { ...session.state.gains, kp: 1 }, by));
    const answer = session.invokeCommand("patch", { set: { "gains.kp": 3 }, base: now() }, { by: peer("strip") }) as { rev: number };
    expect(answer).toMatchObject({ set: { "gains.kp": 1 } });
    session.invokeCommand("patch", { set: { "gains.kp": 0.4 }, base: answer.rev }, { by: peer("strip") });
    expect(session.state.gains.kp).toBe(0.4);
  });

  it("answers with what a watcher made of it", async () => {
    session.onState((key) => key === "tracker_type" && session.setState("tracker_type", "hybrid"));
    expect(await patch({ tracker_type: "kcf" })).toMatchObject({ set: { tracker_type: "hybrid" } });
    await flush();
    expect(seen.at(-1)).toMatchObject({ key: "tracker_type", value: "hybrid" });
  });
});

const peer = (name: string): Caller => ({ kind: "peer", name });

it("a command's caller is the window that called, or whom its context names; without either it is an error", async () => {
  const [a] = createEndpointPair(), channel = new Channel(a);
  expect(callerOf({ channel, by: peer("strip") })).toBe(OPERATOR);
  expect(callerOf({ by: peer("strip") })).toEqual(peer("strip"));
  expect(() => callerOf({})).toThrow("needs to know its caller");
  const called = vi.fn();
  session.command("setTrackerType", async (_type, ctx) => called(callerOf(ctx)));
  await agent.request({ kind: "command", session: "split-tracking", command: "setTrackerType", argument: { type: "kcf" } });
  expect(called).toHaveBeenCalledWith({ kind: "agent", name: "Agent" });
});

it("what the session sets is its own unless it names whom it sets it for", () => {
  const told: unknown[] = [];
  session.followState(({ by, set }) => told.push([by, Object.keys(set)]));
  told.length = 0;
  session.setState("serials", { L: "1" });
  session.setState("gains", { kp: 1, ki: 0, kd: 0 }, peer("strip"));
  expect(told).toEqual([["session", ["serials"]], ["strip", ["gains"]]]);
  expect([session.lastSet("serials"), session.lastSet("gains.kp") > 0, session.lastSet("gains.ki")]).toEqual([0, true, 0]);
});

describe("a claim", () => {
  const taken = (path: string, by: string) => ({ code: "refused", message: `${path} is controlled by ${by}` });
  function claim(by: Caller, paths: string[]) {
    const stop = new AbortController(), progress = vi.fn();
    const done = Promise.resolve().then(() => session.invokeCommand("claim", { paths }, { by, signal: stop.signal, progress }));
    done.catch(() => {});
    return { done, progress, cancel: () => stop.abort(new Error("left")) };
  }
  const peerPatch = (by: string, set: object, base = now()) => session.invokeCommand("patch", { set, base }, { by: peer(by) }) as Promise<unknown>;
  const holders = () => (session.agentSnapshot() as { status: { claims?: Record<string, string> } }).status.claims ?? {};

  it("knows the operator and the Agent by their kind, not by a name", async () => {
    const mine = claim({ kind: "agent", name: "agent" }, ["gains.kp"]);
    await flush();
    for (const name of ["operator", "Agent", "agent", "user"]) {
      expect(() => session.invokeCommand("patch", { set: { "gains.kd": 1 } }, { by: peer(name) })).toThrow("needs the revision");
      expect(() => peerPatch(name, { "gains.kp": 1 })).toThrow("gains.kp is controlled by Agent");
    }
    await agentPatch({ "gains.kp": 1 });
    mine.cancel();
  });

  it("lets only its caller change its paths, and tells it where to go on from", async () => {
    const strip = claim(peer("strip"), ["gains.kp"]);
    await flush();
    expect(strip.progress.mock.calls).toEqual([[{ rev: now(), set: { "gains.kp": 0.5 } }]]);
    expect(holders()).toEqual({ "gains.kp": "strip" });
    await expect(patch({ "gains.kp": 1, "gains.ki": 1 })).rejects.toMatchObject(taken("gains.kp", "strip"));
    await expect(agentPatch({ gains: { kp: 1 } })).rejects.toMatchObject(taken("gains.kp", "strip"));
    expect(() => peerPatch("other", { "gains.kp": 1 })).toThrow("gains.kp is controlled by strip");
    expect(session.state.gains).toEqual({ kp: 0.5, ki: 0, kd: 0 });
    await patch({ "gains.ki": 1 });
    expect(peerPatch("strip", { "gains.kp": 2 })).toMatchObject({ set: { "gains.kp": 2 } });
  });

  it("puts a window's whole-field write back when it changes a claimed value, and takes one that does not", async () => {
    claim(peer("strip"), ["gains.kp"]);
    await flush();
    const write = (value: object) => window.emit(topic.setState("split-tracking"), { key: "gains", value, edit: 7 });
    write({ kp: 9, ki: 3, kd: 0 });
    await flush();
    expect(session.state.gains).toEqual({ kp: 0.5, ki: 0, kd: 0 });
    expect(seen).toEqual([{ key: "gains", value: { kp: 0.5, ki: 0, kd: 0 }, edit: 7 }]);
    write({ kp: 0.5, ki: 3, kd: 0 });
    await flush();
    expect(session.state.gains.ki).toBe(3);
  });

  it("is all or nothing, one per path, of single values that can be claimed, and never the operator's", async () => {
    const strip = claim(peer("strip"), ["gains.kp"]);
    await flush();
    await expect(claim(peer("other"), ["gains.ki", "gains.kp"]).done).rejects.toMatchObject(taken("gains.kp", "strip"));
    await expect(claim(peer("strip"), ["gains.kp"]).done).rejects.toMatchObject(taken("gains.kp", "strip"));
    expect(holders()).toEqual({ "gains.kp": "strip" });
    for (const paths of [["gains"], ["gains.x1"], ["undistort.L"], ["tracker_type"], [], Array(65).fill("gains.kd")])
      await expect(claim(peer("other"), paths).done).rejects.toMatchObject({ code: "invalid" });
    await expect(claim(OPERATOR, ["gains.kd"]).done).rejects.toMatchObject({ code: "invalid" });
    strip.cancel();
    await expect(strip.done).rejects.toThrow("left");
    expect(holders()).toEqual({});
    await patch({ "gains.kp": 1 });
  });

  it("loses what the operator takes over, and ends when nothing is left", async () => {
    const strip = claim(peer("strip"), ["gains.kp", "gains.ki", "tile.w"]);
    await flush();
    await window.request(topic.takeOver("split-tracking"), { paths: ["gains.kp", "gains.kd"] });
    expect(strip.progress).toHaveBeenLastCalledWith({ lost: ["gains.kp"], by: "operator" });
    expect(holders()).toEqual({ "gains.ki": "strip", "tile.w": "strip" });
    await patch({ "gains.kp": 1 });
    const before = now();
    await window.request(topic.takeOver("split-tracking"), { paths: ["gains.ki", "tile.w"] });
    expect(() => peerPatch("strip", { "gains.ki": 1 }, before)).toThrow("gains.ki was set by the operator");
    await expect(strip.done).resolves.toEqual({ reason: "taken over" });
    expect(holders()).toEqual({});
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
    expect(pair.write(OPERATOR, { low: 12 })).toEqual({ rev: 1, set: { low: 12, high: 12 } });
    expect(watched.mock.calls).toEqual([["low", 12, OPERATOR], ["high", 12, OPERATOR]]);
    expect(pair.write(OPERATOR, { low: 3 })).toEqual({ rev: 2, set: { low: 3 } });
  });
  it("refuses the patch whole when another caller claimed it", async () => {
    const pair = new ServerSession("pair", { ...contract, claimable: ["high"] }), stop = new AbortController();
    void (pair.invokeCommand("claim", { paths: ["high"] }, { by: peer("strip"), signal: stop.signal, progress() {} }) as Promise<unknown>).catch(() => {});
    expect(() => pair.write(OPERATOR, { low: 12 })).toThrow("high is controlled by strip");
    expect(pair.state).toMatchObject({ low: 0, high: 10 });
    stop.abort();
    pair.write(OPERATOR, { low: 12 });
  });
  it("is corrected in the window that wrote it", async () => {
    const pair = new ServerSession("pair", contract), [a, b] = createEndpointPair(), got: unknown[] = [];
    const server = new Channel(a), client = new Channel(b);
    client.on(topic.state("pair"), (value) => got.push(value));
    pair.attach(server);
    pair.subscribe(server, 1);
    client.emit(topic.setState("pair"), { key: "low", value: 20, edit: 1 });
    await flush();
    expect(got).toEqual([{ key: "high", value: 20 }]);
  });
});

it("followState tells the whole state, then every change with who made it, and no refused one", async () => {
  const told: unknown[] = [];
  const { state } = session, end = session.followState((change) => told.push(change));
  const from = now();
  await patch({ "gains.kp": 1 });
  await agentPatch({ "gains.ki": 2 });
  session.setState("serials", { L: "1" });
  session.onAdmit((next) => { if (next.tile.w === 99) throw new Error("no"); return next; });
  await patch({ "tile.w": 99 }).catch(() => {});
  end();
  await patch({ "gains.kd": 3 });
  expect(told).toEqual([
    { rev: from, set: expect.objectContaining({ gains: { kp: 0.5, ki: 0, kd: 0 }, tile: { w: 512, h: 512 } }) },
    { rev: from + 1, by: "operator", set: { gains: { kp: 1, ki: 0, kd: 0 } } },
    { rev: from + 2, by: "Agent", set: { gains: { kp: 1, ki: 2, kd: 0 } } },
    { rev: from + 3, by: "session", set: { serials: { L: "1" } } },
  ]);
  expect(state.tile.w).toBe(512);
});

it("followState leaves out what a loop finds, until the loop is over", async () => {
  const link = new Hub().add(new ServerSession("mirror-link", mirrorLink));
  const told: unknown[] = [];
  link.followState(({ by, set }) => told.push([by, set]));
  told.length = 0;
  link.command("steer", async (_at, ctx) => link.setState("verge", 0.2, callerOf(ctx)));
  link.setState("verge", 0.1);
  await link.invokeCommand("steer", null, { by: { kind: "agent", name: "Agent" } });
  link.setState("verge", 0.3);
  expect(told).toEqual([["Agent", { verge: 0.2 }]]);
  link.keepFound();
  expect(told.slice(1)).toEqual([["session", { verge: 0.3 }], ["session", { shift: 0 }]]);
});

it("paths end at single values: arrays, nulls and empty objects are one", () => {
  const defaults = { a: { b: 1, c: [1, 2] }, d: null, e: {} };
  expect(["a.b", "a.c", "d", "e"].every((path) => namesOneValue(defaults, path))).toBe(true);
  expect(["a", "a.missing", "a.c.0", "d.x", "x", "toString", "__proto__.x"].some((path) => namesOneValue(defaults, path))).toBe(false);
  expect(pathsOf(defaults, { a: { b: 2, c: [3] }, d: { x: 1 } })).toEqual([["a.b", 2], ["a.c", [3]], ["d", { x: 1 }]]);
  const next = withValue(defaults, "a.b", 5);
  expect(next).toEqual({ ...defaults, a: { b: 5, c: [1, 2] } });
  expect(next.a.c).toBe(defaults.a.c);
});

it("each eye's decoder can be patched, also before anyone chose one", () => {
  for (const field of ["enabled", "kind", "algorithm", "view"]) expect(namesOneValue(mirrorLink.state, `decoder_eyes.R.${field}`)).toBe(true);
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
