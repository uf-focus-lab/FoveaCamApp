// The orchestrator/probe-side store client talking to the MAIN authority over a
// fake parentPort link to `StoreMain.attachProcess` (config-store-main-authority.md).
// Covers: a child's read/write persists in main; a write from ONE child fires
// another child's live `subscribe()` (the cross-instance broadcast that fixes
// D1); an originator is not double-notified; and the decay regression — after a
// child "instance" drops, a FRESH child still reads/writes the same authoritative
// doc (a store connection never dies with an instance).

import { describe, expect, it, vi } from "vitest";
import { StoreMain } from "../electron/store-main";
import { createStoreClient, messageTransport } from "@lib/store-client";
import type { StoreFsBackend } from "@lib/store-authority";
import { wireDecode, wireEncode } from "@lib/store-codec";

function memFs(): StoreFsBackend & { disk: Map<string, unknown> } {
  const disk = new Map<string, unknown>();
  const key = (s: string[]) => s.join("/");
  return {
    disk,
    read: async <T>(s: string[], fb: T) =>
      (disk.has(key(s)) ? structuredClone(disk.get(key(s))) : fb) as T,
    write: async (s, v) => void disk.set(key(s), structuredClone(v)),
    clear: async (s) => void disk.delete(key(s)),
    list: async () => [],
  };
}

/** Connect a fresh proxy "child instance" to a StoreMain via an in-memory link. */
function connectChild(main: StoreMain) {
  let deliver: (msg: any) => void = () => {};
  const link = main.attachProcess((msg) => deliver(msg));
  const transport = messageTransport({
    post: (msg) => link.handleMessage(msg),
    onMessage: (cb) => {
      deliver = cb as (msg: any) => void;
    },
  });
  return { proxy: createStoreClient(transport), detach: link.detach };
}

describe("process store client ↔ main authority", () => {
  it("invalidates a directory on new and edited records without changing document subscriptions", async () => {
    const main = new StoreMain(() => {}, memFs());
    const reader = connectChild(main);
    const writer = connectChild(main);
    const changed = vi.fn(), exact = vi.fn();
    const stop = reader.proxy.subscribeDirectory("records", changed);
    reader.proxy.subscribe("records", exact);
    await writer.proxy.write(["records", "new"], { x: 1 });
    await writer.proxy.update(["records", "new"], { x: 2 });
    await writer.proxy.write(["records", "nested", "item"], {});
    expect(changed).toHaveBeenCalledTimes(2);
    expect(exact).not.toHaveBeenCalled();
    stop();
    await writer.proxy.clear(["records", "new"]);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("read/write round-trips through the main authority", async () => {
    const fs = memFs();
    const main = new StoreMain(() => {}, fs);
    const { proxy } = connectChild(main);
    expect(await proxy.read(["cfg"], { x: 0 })).toEqual({ x: 0 });
    await proxy.write(["cfg"], { x: 7 });
    expect(fs.disk.get("cfg")).toEqual({ x: 7 });
    expect(await proxy.read(["cfg"], {})).toEqual({ x: 7 });
  });

  it("a write on one instance fires another instance's live subscribe (cross-instance)", async () => {
    const main = new StoreMain(() => {}, memFs());
    const a = connectChild(main);
    const b = connectChild(main);
    const seenA = vi.fn();
    const seenB = vi.fn();
    a.proxy.subscribe(["cfg"], seenA);
    b.proxy.subscribe(["cfg"], seenB);

    await a.proxy.write(["cfg"], { anaglyph_style: "BC" });

    // B (a different instance) sees the edit live; A sees it exactly once
    // (locally, from its own write) with NO double from a main echo.
    expect(seenB).toHaveBeenCalledTimes(1);
    expect(seenB).toHaveBeenCalledWith({ anaglyph_style: "BC" });
    expect(seenA).toHaveBeenCalledTimes(1);
    expect(seenA).toHaveBeenCalledWith({ anaglyph_style: "BC" });
  });

  it("update() merges and broadcasts the merged doc", async () => {
    const main = new StoreMain(() => {}, memFs());
    const a = connectChild(main);
    const b = connectChild(main);
    const seenB = vi.fn();
    await a.proxy.write(["cfg"], { x: 1 });
    b.proxy.subscribe(["cfg"], seenB);
    await a.proxy.update(["cfg"], { y: 2 });
    expect(seenB).toHaveBeenCalledWith({ x: 1, y: 2 });
    expect(await b.proxy.read(["cfg"], {})).toEqual({ x: 1, y: 2 });
  });

  it("a window's patch reaches a process subscriber and a process write reaches the window", async () => {
    const pushed: Array<{ path: string[]; value: unknown }> = [];
    const wc = { id: 7, once: () => {}, isDestroyed: () => false } as any;
    const main = new StoreMain((_wc, path, value) => pushed.push({ path, value: wireDecode(value as string) }), memFs());
    const child = connectChild(main);
    const seen = vi.fn();
    child.proxy.subscribe(["cfg"], seen);
    await main.read(wc, ["cfg"], wireEncode({}));
    await main.patch(wc, ["cfg"], wireEncode([{ key: "a", value: 1 }]));
    expect(seen).toHaveBeenCalledWith({ a: 1 });
    expect(pushed).toEqual([]);
    await child.proxy.update(["cfg"], { b: 2 });
    expect(pushed).toEqual([{ path: ["cfg"], value: { a: 1, b: 2 } }]);
  });

  it("a rejected request rejects the caller and leaves later requests working", async () => {
    const fs = memFs();
    const main = new StoreMain(() => {}, fs);
    const { proxy } = connectChild(main);
    const write = fs.write;
    fs.write = async () => { throw new Error("disk full"); };
    await expect(proxy.write(["cfg"], { x: 1 })).rejects.toThrow("disk full");
    fs.write = write;
    await proxy.write(["cfg"], { x: 2 });
    expect(fs.disk.get("cfg")).toEqual({ x: 2 });
  });

  it("counts write, update and clear calls", async () => {
    const { proxy } = connectChild(new StoreMain(() => {}, memFs()));
    await proxy.write(["cfg"], {});
    await proxy.update(["cfg"], { a: 1 });
    await proxy.clear(["cfg"]);
    expect(proxy.counts()).toEqual({ writes: 1, updates: 1, clears: 1 });
  });

  it("DECAY regression: a fresh instance reads/writes the same doc after the old one drops", async () => {
    const fs = memFs();
    const main = new StoreMain(() => {}, fs);

    const first = connectChild(main);
    await first.proxy.write(["cfg"], { v: 1 });
    first.detach(); // the "old instance" dies — its subscriptions are dropped

    // A brand-new instance connects and must see the persisted value + persist more.
    const second = connectChild(main);
    expect(await second.proxy.read(["cfg"], {})).toEqual({ v: 1 });
    await second.proxy.write(["cfg"], { v: 2 });
    expect(fs.disk.get("cfg")).toEqual({ v: 2 });
  });
});
