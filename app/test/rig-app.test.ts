// The kit of the triple apps: a visit starts from nothing, is closed in reverse, and its
// commands exist only while it runs.

import { beforeEach, expect, it, vi } from "vitest";
import { Channel, cmd, defineContract, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const log = vi.hoisted(() => [] as string[]);
const rig = vi.hoisted(() => ({ missing: false }));

vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => rig.missing ? null : ({
    leases: Object.fromEntries(["L", "C", "R"].map((serial) => [serial, { camera: { serial }, release: () => log.push(`release ${serial}`) }])),
  }),
}));

import { defineRigApp, type Rig } from "@orchestrator/rig-app";
import { onReport } from "@orchestrator/diagnostics";
import { setGraph } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";

const contract = defineContract({
  hardware: true,
  state: { serials: {} as Partial<Record<"L" | "C" | "R", string>>, size: 1 },
  telemetry: { ready: false as boolean, count: 0, shown: 0, last: 0 },
  frames: [] as const,
  commands: { count: cmd<void, number>(), setSize: cmd<number>() },
});

let fail = false;
/** Set: `open` waits for it. */
let slow: Promise<void> | null = null;
/** What the last visit was given, and what it answers. */
let handle: { telemetry(patch: object): void; fail(reason: string): void; setState(key: string, value: unknown): void };
let working: string | null = null;
let finishing: Promise<void> | null = null;
const open = vi.fn(({ scope }: Rig, s: typeof handle) => {
  let count = 0;
  handle = s;
  if (finishing) scope.defer(() => finishing!);
  scope.defer(() => void log.push("visit closed"));
  if (fail) throw new Error("no lens");
  const visit = {
    commands: { count: async () => (s.telemetry({ count: ++count, last: count }), count) },
    watch: { size: (value: number) => s.telemetry({ shown: value }) },
    busy: () => working,
  };
  return slow ? slow.then(() => visit) : visit;
});

function start(camerasOptional = false) {
  const session = defineRigApp("kit", contract, {
    files: null, camerasOptional, keep: ["last"], settings: { setSize: (size) => ({ size }) }, expose: () => ({ count: null, setSize: null }), open: open as never,
  });
  const [a, b] = createEndpointPair();
  const server = new Channel(a), client = new Channel(b);
  const telemetry: Record<string, unknown> = {}, status: { error?: string | null; reopen?: boolean } = {};
  client.on(topic.telemetry("kit"), (patch: object) => Object.assign(telemetry, patch));
  client.on(topic.status("kit"), (next: object) => Object.assign(status, next));
  session.attach(server);
  return {
    session, telemetry, status,
    call: (name: string, arg?: unknown) => client.request(topic.command("kit", name), arg),
    async visit() {
      session.subscribe(server);
      session.open();
      for (let i = 0; i < 10; i++) await flush();
    },
    async settled() {
      for (let i = 0; i < 30; i++) await flush();
    },
    async leave() {
      session.releaseResources();
      await session.drained();
      await flush();
    },
  };
}

beforeEach(() => {
  log.length = 0;
  fail = false;
  slow = finishing = working = null;
  rig.missing = false;
  setGraph(memoryGraph());
});

it("starts every visit from nothing, and keeps only the telemetry it names", async () => {
  const app = start();
  await app.visit();
  expect([await app.call("count"), await app.call("count")]).toEqual([1, 2]);
  await app.leave();
  expect((app.session.agentSnapshot() as { telemetry: object }).telemetry).toMatchObject({ ready: false, count: 0, last: 2 });
  await app.visit();
  expect(await app.call("count")).toBe(1);
});

it("closes in reverse: the visit before the cameras", async () => {
  const app = start();
  await app.visit();
  await app.leave();
  expect(log).toEqual(["visit closed", "release L", "release C", "release R"]);
});

it("refuses a call while the app is closed, but takes a setting", async () => {
  const app = start();
  await expect(app.call("count")).rejects.toMatchObject({ code: "not_ready", message: "kit is not open" });
  await app.call("setSize", 3);
  expect(app.session.state.size).toBe(3);
  await app.visit();
  await app.call("setSize", 4);
  await flush();
  expect(app.telemetry.shown).toBe(4);
});

it("lets everything go when opening fails, and says why", async () => {
  fail = true;
  const app = start();
  await app.visit();
  expect(log).toEqual(["visit closed", "release L", "release C", "release R"]);
  expect(app.status.error).toContain("no lens");
  fail = false;
  await app.leave();
  await app.visit();
  expect(await app.call("count")).toBe(1);
});

it("an app closed while it opens never becomes ready, and lets everything go", async () => {
  let done = () => {};
  slow = new Promise((resolve) => (done = resolve));
  const app = start();
  await app.visit();
  await expect(app.call("count")).rejects.toThrow("kit is not open");
  const left = app.leave();
  done();
  await left;
  expect(app.telemetry.ready ?? false).toBe(false);
  await expect(app.call("count")).rejects.toThrow("kit is not open");
  expect(log).toEqual(["visit closed", "release L", "release C", "release R"]);
});

it("applies at its start what was written while it opened", async () => {
  let done = () => {};
  slow = new Promise((resolve) => (done = resolve));
  const app = start();
  await app.visit();
  await app.call("setSize", 5);
  expect(app.telemetry.shown).toBe(0);
  done();
  await flush();
  await flush();
  expect(app.telemetry).toMatchObject({ ready: true, shown: 5 });
});

it.each([false, true])("without cameras opens only an app that asks for it (%s)", async (optional) => {
  rig.missing = true;
  const app = start(optional);
  await app.visit();
  expect(app.telemetry.ready ?? false).toBe(false);
  if (optional) expect(await app.call("count")).toBe(1);
  else await expect(app.call("count")).rejects.toThrow("kit is not open");
  await app.leave();
});

it("stays busy until its last cleanup has run, though it takes no call", async () => {
  let done = () => {};
  finishing = new Promise((resolve) => (done = resolve));
  const app = start();
  await app.visit();
  working = "writing";
  const left = app.leave();
  await flush();
  await expect(app.call("count")).rejects.toThrow("kit is not open");
  expect(app.session.busyReason()).toBe("writing");
  handle.telemetry({ last: 7 });
  done();
  await left;
  expect(app.session.busyReason()).toBeNull();
  expect((app.session.agentSnapshot() as { telemetry: object }).telemetry).toMatchObject({ last: 7 });
});

it("drops what a visit says once it has ended", async () => {
  const app = start();
  await app.visit();
  const old = handle;
  await app.leave();
  await app.visit();
  old.telemetry({ last: 9 });
  old.setState("size", 9);
  const reports: string[] = [];
  onReport((scope, message) => { reports.push(`${scope}: ${message}`); });
  old.fail("an old story");
  onReport(() => {});
  await flush();
  expect(reports).toEqual(["kit: an old story"]);
  expect(app.telemetry.last ?? 0).toBe(0);
  expect(app.session.state.size).toBe(1);
  expect(app.status.error ?? null).toBeNull();
});

it.each([
  ["throws", () => { fail = true; }, () => { fail = false; }],
  ["finds no cameras", () => { rig.missing = true; }, () => { rig.missing = false; }],
])("runs an opening that %s again when asked, and only then", async (_how, breaks, mends) => {
  const app = start();
  breaks();
  await app.visit();
  await flush();
  expect(app.status).toMatchObject({ reopen: true });
  mends();
  const before = open.mock.calls.length;
  app.session.reopen();
  app.session.reopen();
  await app.settled();
  expect(open.mock.calls.length).toBe(before + 1);
  expect(app.status).toMatchObject({ error: null, reopen: false });
  expect(await app.call("count")).toBe(1);
  app.session.reopen();
  await app.settled();
  expect(open.mock.calls.length).toBe(before + 1);
  await app.leave();
});

it("takes a setting of a visit that opens at its start", async () => {
  let done = () => {};
  slow = new Promise((resolve) => (done = resolve));
  const app = start();
  await app.visit();
  await app.call("setSize", 5);
  expect(app.telemetry.shown).toBe(0);
  done();
  await app.settled();
  expect(app.telemetry.shown).toBe(5);
});
