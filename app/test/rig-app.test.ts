// The kit of the triple apps: a visit starts from nothing, is closed in reverse, and its
// commands exist only while it runs.

import { beforeEach, expect, it, vi } from "vitest";
import { Channel, cmd, defineContract, topic } from "@lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";

const log = vi.hoisted(() => [] as string[]);
const rig = vi.hoisted(() => ({ missing: false, asked: 0 }));

vi.mock("@orchestrator/calibration", () => ({
  acquireTriple: async () => (rig.asked++, rig.missing) ? null : ({
    leases: Object.fromEntries(["L", "C", "R"].map((serial) => [serial, { camera: { serial }, release: () => log.push(`release ${serial}`) }])),
  }),
}));

vi.mock("@orchestrator/motion-session", () => ({
  useMotionLease: (scope: { defer(run: () => void): void }) => {
    scope.defer(() => log.push("mirrors"));
    return { lease: { onExposure: () => () => log.push("exposures"), onFault: () => () => log.push("faults") } };
  },
}));
vi.mock("@orchestrator/triple-app", async (original) => ({
  ...await original<object>(),
  captureAndRecord: () => ({
    attach: (scope: { defer(run: () => void): void }) => scope.defer(() => log.push("files")),
    commands: { captureShot: async () => "kit" }, busy: () => null,
  }),
}));

import { defineRigApp, type Rig } from "@orchestrator/rig-app";
import { takeMirrors } from "@modules/mirror-link/mirrors";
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
let own: object = {};
/** What the visit says at the end of its opening. */
let says: object | null = null;
let takesCameras = true, camerasOptional = false;
/** What the last visit was given, and what it answers. */
let handle: { telemetry(patch: object): void; fail(reason: string): void; setState(key: string, value: unknown): void };
let working: string | null = null;
let finishing: Promise<void> | null = null;
const open = vi.fn(async ({ cameras, scope }: Rig, s: typeof handle) => {
  let count = 0;
  if (takesCameras && !await cameras() && !camerasOptional) return null;
  handle = s;
  if (finishing) scope.defer(() => finishing!);
  scope.defer(() => void log.push("visit closed"));
  if (fail) {
    s.telemetry({ count: 3 });
    throw new Error("no lens");
  }
  const visit = {
    commands: { count: async () => (s.telemetry({ count: ++count, last: count }), count), ...own },
    watch: { size: (value: number) => s.telemetry({ shown: value }) },
    busy: () => working,
  };
  if (says) s.telemetry(says);
  return slow ? slow.then(() => visit) : visit;
});

function start(as: typeof contract = contract) {
  const session = defineRigApp("kit", as, {
    settings: { setSize: (size) => ({ size }) }, expose: () => ({ count: null, setSize: null }), open: open as never,
  });
  const [a, b] = createEndpointPair();
  const server = new Channel(a), client = new Channel(b);
  const telemetry: Record<string, unknown> = {}, status: { error?: string | null; reopen?: boolean } = {};
  client.on(topic.telemetry("kit"), (patch: object) => Object.assign(telemetry, patch));
  client.on(topic.status("kit"), (next: object) => Object.assign(status, next));
  session.attach(server);
  return {
    session, telemetry, status,
    watchStatus: (seen: (next: { progress?: unknown }) => void) => client.on(topic.status("kit"), seen),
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
  own = {};
  says = null;
  fail = false;
  slow = finishing = working = null;
  rig.missing = false;
  rig.asked = 0;
  takesCameras = true;
  camerasOptional = false;
  setGraph(memoryGraph());
});

it("closes in reverse: the visit before the cameras", async () => {
  const app = start();
  await app.visit();
  await app.leave();
  expect(log).toEqual(["visit closed", "release L", "release C", "release R"]);
});

it("closing undoes the calls on the rig in reverse, whatever their order", async () => {
  const captures = { ...contract, commands: { ...contract.commands, captureShot: cmd<void>() } };
  for (const [taken, undone] of [
    [["mirrors", "files"], ["files", "mirrors"]],
    [["files", "mirrors"], ["mirrors", "files"]],
  ]) {
    log.length = 0;
    open.mockImplementationOnce(async (rig: Rig) => {
      await rig.cameras();
      for (const call of taken) call === "files" ? rig.files() : rig.mirrors({ aim() {} });
      return { commands: { count: async () => 1 }, watch: { size() {} }, busy: () => null };
    });
    const app = start(captures);
    await app.visit();
    await app.leave();
    expect(log).toEqual([...undone, "release L", "release C", "release R"]);
  }
});

it("MirrorLink's scan has stopped before the mirrors and the cameras are let go", async () => {
  open.mockImplementationOnce(async (rig: Rig) => {
    await rig.cameras();
    takeMirrors(rig, { aim() {} }, { onExposure() {}, onFault() {} }, () => log.push("forgotten"), async () => {
      await flush();
      log.push("scan stopped");
    });
    return { commands: { count: async () => 1 }, watch: { size() {} }, busy: () => null };
  });
  const app = start();
  await app.visit();
  await app.leave();
  expect(log).toEqual(["scan stopped", "faults", "exposures", "forgotten", "mirrors", "release L", "release C", "release R"]);
});

it("an app that never asks for cameras opens none, and is ready", async () => {
  takesCameras = false;
  const app = start(), steps: unknown[] = [];
  app.watchStatus(({ progress }) => { if (progress) steps.push(progress); });
  await app.visit();
  expect(steps).toEqual([]);
  expect(app.telemetry.ready).toBe(true);
  expect(app.status.reopen ?? false).toBe(false);
  await app.leave();
  expect(rig.asked).toBe(0);
  expect(log).toEqual(["visit closed"]);
});

it("an app's own capture command goes before the kit's", async () => {
  const captures = { ...contract, commands: { ...contract.commands, captureShot: cmd<void, string>() } };
  const app = start(captures as never);
  expect(await app.call("captureShot")).toBe("kit");
  own = { captureShot: async () => "own" };
  await app.visit();
  expect(await app.call("captureShot")).toBe("own");
  await app.leave();
  expect(await app.call("captureShot")).toBe("kit");
});

it("leaves the `ready` an opening publishes itself", async () => {
  says = { ready: false };
  const app = start();
  await app.visit();
  expect(app.telemetry.ready).toBe(false);
  expect(await app.call("count")).toBe(1);
});

it("lets everything go when open returns nothing, and offers another try", async () => {
  open.mockImplementationOnce(async (rig: Rig) => (await rig.cameras(), null));
  const app = start();
  await app.visit();
  expect(log).toEqual(["release L", "release C", "release R"]);
  expect(app.status.reopen).toBe(true);
  await expect(app.call("count")).rejects.toThrow("kit is not open");
});

it("refuses a call before the app opens, but takes a setting", async () => {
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
  expect(app.status.reopen).toBe(true);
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

it("hands writes over from `rig.watch` on, first those made before it, each once", async () => {
  const seen: unknown[] = [];
  open.mockImplementationOnce(async (rig: Rig, s) => {
    rig.watch({ size: (value: number) => void seen.push(value) });
    s.setState("size", 1); // what an opening loads or derives
    await slow;
    return await rig.cameras() ? { commands: { count: async () => 1 }, watch: { size() {} }, busy: () => null } : null;
  });
  let done = () => {};
  slow = new Promise((resolve) => (done = resolve));
  const app = start();
  await app.call("setSize", 4);
  await app.visit();
  expect(seen).toEqual([4]);
  await app.call("setSize", 5);
  done();
  await app.settled();
  expect(seen).toEqual([4, 5]);
  await app.call("setSize", 6);
  await app.leave();
  await app.call("setSize", 7);
  expect(seen).toEqual([4, 5, 6]);
});

it.each([false, true])("without cameras opens only an app that goes on without them (%s)", async (optional) => {
  rig.missing = true;
  camerasOptional = optional;
  const app = start();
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
  done();
  await left;
  expect(app.session.busyReason()).toBeNull();
});

it("another try starts from nothing", async () => {
  const app = start();
  fail = true;
  await app.visit();
  expect(app.telemetry.count).toBe(3);
  fail = false;
  app.session.reopen();
  await app.settled();
  expect(app.telemetry).toMatchObject({ ready: true, count: 0 });
});

it("drops what an opening says once it is given up", async () => {
  const app = start();
  fail = true;
  await app.visit();
  const old = handle;
  fail = false;
  app.session.reopen();
  await app.settled();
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
