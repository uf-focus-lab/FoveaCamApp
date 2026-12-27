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
const open = vi.fn(({ scope }: Rig, s: { telemetry(patch: object): void }) => {
  let count = 0;
  scope.defer(() => void log.push("visit closed"));
  if (fail) throw new Error("no lens");
  const visit = {
    commands: { count: async () => (s.telemetry({ count: ++count, last: count }), count) },
    watch: { size: (value: number) => s.telemetry({ shown: value }) },
  };
  return slow ? slow.then(() => visit) : visit;
});

function start(camerasOptional = false) {
  const session = defineRigApp("kit", contract, {
    files: null, camerasOptional, keep: ["last"], settings: { setSize: (size) => ({ size }) }, expose: () => ({ count: null, setSize: null }), open: open as never,
  });
  const [a, b] = createEndpointPair();
  const server = new Channel(a), client = new Channel(b);
  const telemetry: Record<string, unknown> = {}, status: { error?: string | null } = {};
  client.on(topic.telemetry("kit"), (patch: object) => Object.assign(telemetry, patch));
  client.on(topic.status("kit"), (next: object) => Object.assign(status, next));
  session.attach(server);
  return {
    session, telemetry, status,
    call: (name: string, arg?: unknown) => client.request(topic.command("kit", name), arg),
    async visit() {
      session.subscribe(server);
      for (let i = 0; i < 10; i++) await flush();
    },
    async leave() {
      session.unsubscribe(server);
      await session.drained();
      await flush();
    },
  };
}

beforeEach(() => {
  log.length = 0;
  fail = false;
  slow = null;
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
  expect(app.telemetry.shown).toBeUndefined();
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
