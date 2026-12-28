// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What MAIN does with each message an instance posts, over a fake process.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstanceToMain } from "@lib/orchestrator/instance-messages";
import { onFrom } from "../electron/ipc";
import { createInstances, type InstanceDeps, type KnownWindow } from "../electron/instances";

const forked = vi.hoisted(() => [] as unknown[]);
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    utilityProcess: {
      fork: () => {
        const proc = Object.assign(new EventEmitter(), { pid: undefined, sent: [] as unknown[], kill: () => true });
        forked.push(Object.assign(proc, { postMessage: (message: unknown) => proc.sent.push(message) }));
        return proc;
      },
    },
    MessageChannelMain: class { port1 = {}; port2 = {}; },
  };
});
vi.mock("../electron/ipc", () => ({ broadcast: vi.fn(), onFrom: vi.fn(), pushTo: vi.fn() }));

type Proc = EventEmitter & { sent: { type: string; id?: number }[] };
let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "fovea-main-")); });
afterEach(() => { forked.length = 0; rmSync(dir, { recursive: true, force: true }); });

function open() {
  const store = { handleMessage: vi.fn(), detach: vi.fn() };
  const connector = { receive: vi.fn(), dispose: vi.fn() };
  const deps = {
    dir, data: dir, crashDumpsDir: path.join(dir, "dumps"), crashLogsDir: path.join(dir, "logs"),
    storeMain: { attachProcess: () => store },
    agentRequests: { receive: vi.fn(), rejectInstance: vi.fn() },
    connector: { attachApp: () => connector },
    hardware: { writeWatchdogState: vi.fn(), ensureJanitor: vi.fn(async () => true) },
    windowBySender: new Map<number, KnownWindow>(), webContentsByWindowId: new Map(),
    openViewer: vi.fn(),
  };
  const instances = createInstances(deps as unknown as InstanceDeps);
  const inst = instances.registry.open("manual-control");
  const proc = forked.at(-1) as Proc;
  return { deps, store, connector, instances, inst, proc, post: (message: InstanceToMain) => void proc.emit("message", message) };
}

it("routes every message to the part of MAIN that owns it", async () => {
  const h = open();
  h.post({ type: "controller:port", path: "/dev/tty.test" });
  expect(h.instances.registry.serialPaths()).toEqual(["/dev/tty.test"]);
  h.post({ type: "recording:finished", path: "/tmp/a.fcap" });
  expect(h.deps.openViewer).toHaveBeenCalledWith("/tmp/a.fcap");
  h.post({ type: "agent:result", id: 3, ok: true, value: 1 });
  expect(h.deps.agentRequests.receive).toHaveBeenCalledWith(h.inst.id, expect.objectContaining({ id: 3 }));
  h.post({ type: "connector" } as InstanceToMain);
  expect(h.connector.receive).toHaveBeenCalledOnce();
  h.post({ type: "store:req" } as InstanceToMain);
  h.post({ type: "store:subscribe" } as InstanceToMain);
  expect(h.store.handleMessage).toHaveBeenCalledTimes(2);

  const drained = h.instances.drainSessions();
  const { id } = h.proc.sent.find(({ type }) => type === "window:drain")!;
  h.post({ type: "window:drain-result", id: id!, ok: false, reason: "recording" });
  expect(await drained).toEqual({ ok: false, reason: "recording" });
});

it("says when a drained app's mirrors were not confirmed off, and ends the instance either way", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const disarmed of [true, false]) {
    said.mockClear();
    const h = open();
    const drained = h.instances.drainSessions();
    const { id } = h.proc.sent.find(({ type }) => type === "window:drain")!;
    h.post({ type: "window:drain-result", id: id!, ok: true, disarmed });
    expect(await drained).toEqual({ ok: true });
    expect(h.proc.sent.at(-1)).toEqual({ type: "shutdown" });
    expect(said.mock.calls.flat().filter((line) => /not|without its mirrors/.test(String(line)))).toHaveLength(disarmed ? 0 : 1);
  }
  said.mockRestore();
});

it("asks nothing of an app that is already ending, and takes its ack for the mirrors", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  const ending = open();
  ending.instances.registry.teardown(ending.inst.id);
  expect(await ending.instances.drainSessions()).toEqual({ ok: true }); // though it still records
  expect(ending.proc.sent.some(({ type }) => type === "window:drain")).toBe(false);

  // Its window closes while it is asked, and it ends before it answers.
  const asked = open(), drained = asked.instances.drainSessions();
  asked.instances.registry.teardown(asked.inst.id);
  asked.post({ type: "quiesced" });
  asked.proc.emit("exit", 0);
  expect(await drained).toEqual({ ok: true });
  expect(said.mock.calls.flat().filter((line) => /without its mirrors/.test(String(line)))).toEqual([]);
  said.mockRestore();
});

it("passes on how the opening ended", async () => {
  const h = open(), opened = h.instances.registry.opened(h.inst.id);
  h.post({ type: "opening", ready: true });
  expect(await opened).toMatchObject({ ready: true });
});

it("records a teardown's steps, its ack and its exit", () => {
  const h = open();
  h.instances.registry.teardown(h.inst.id);
  expect(h.proc.sent.at(-1)).toEqual({ type: "shutdown" });
  h.post({ type: "teardown", event: { at: "begin", cause: "requested" } });
  h.post({ type: "teardown", event: { at: "done", step: "mirrors", outcome: "disarmed", ms: 4 } });
  h.post({ type: "finalizing" });
  h.post({ type: "quiesced" });
  h.proc.emit("exit", 0);
  expect(h.instances.exits()).toMatchObject({
    acked: 1, recent: [{ app: "manual-control", outcome: "acked", steps: [{ step: "mirrors", ms: 4 }] }],
  });
  expect(h.deps.hardware.ensureJanitor).not.toHaveBeenCalled();
});

it("records a death without an ack and what its sweep did", async () => {
  const h = open();
  h.proc.emit("exit", 6);
  await vi.waitFor(() => expect(h.instances.exits().recent[0]).toMatchObject({ outcome: "died", code: 6, swept: true }));
  expect(h.deps.hardware.ensureJanitor).toHaveBeenCalledOnce();
});

it("names a channel's window from its own table, whatever the page sends", () => {
  vi.mocked(onFrom).mockClear();
  const h = open();
  const connect = vi.mocked(onFrom).mock.calls.find(([channel]) => channel === "orchestrator:connect")![1] as (event: unknown, ...sent: unknown[]) => void;
  h.deps.windowBySender.set(7, { windowId: "projection-1", caller: { class: "projection" } });
  const forged = { class: "app", app: "manual-control", caller: { class: "app", app: "manual-control" } };
  connect({ sender: { id: 7, postMessage: vi.fn() } }, forged);
  expect(h.proc.sent.at(-1)).toEqual({ type: "channel:connect", windowId: "projection-1", caller: { class: "projection" } });
  connect({ sender: { id: 8, postMessage: vi.fn() } }, forged);
  expect(h.proc.sent.at(-1)).toEqual({ type: "channel:connect", windowId: null, caller: null });
});
