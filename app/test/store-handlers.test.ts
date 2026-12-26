// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { beforeEach, expect, it, vi } from "vitest";
import type { WindowClass } from "@lib/windows";
import type { StoreMain } from "../electron/store-main";

const h = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, ...args: any[]) => unknown>(), trashed: [] as string[] }));
vi.mock("electron", () => ({ shell: { trashItem: async (file: string) => void h.trashed.push(file) } }));
vi.mock("node:fs", async (real) => ({ ...await real<typeof import("node:fs")>(), existsSync: () => true }));
vi.mock("../electron/connector-popup", () => ({ POPUP_DOCUMENT: "connector-popup" }));
vi.mock("../electron/ipc", () => ({
  handleFrom: (channel: string, fn: never) => void h.handlers.set(channel, fn),
  handle: (channel: string, fn: (...args: unknown[]) => unknown) => void h.handlers.set(channel, (_e, ...args) => fn(...args)),
}));
const { serveStore } = await import("../electron/store-handlers");

const store = { read: vi.fn(), readOnce: vi.fn(), patch: vi.fn(), clear: vi.fn(), list: vi.fn() };
const senders: Record<number, WindowClass> = { 1: "config", 2: "app", 3: "projection" };
const call = async (channel: string, sender: number, path: string[], ...rest: unknown[]) => h.handlers.get(channel)!({ sender: { id: sender } }, path, ...rest);

beforeEach(() => {
  vi.clearAllMocks();
  h.trashed = [];
  serveStore(store as unknown as StoreMain, ({ id }) => senders[id]);
});

it.each(["store:patch", "store:clear", "store:trash"])("%s asks which window sent it before anything is written", async (channel) => {
  const triple = ["triples", "abc"];
  for (const sender of [2, 3, 9]) await expect(call(channel, sender, triple, "[]")).rejects.toThrow("window may not write triples/abc");
  await expect(call(channel, 1, ["connector"], "[]")).rejects.toThrow();
  expect([store.patch, store.clear].flatMap((fn) => fn.mock.calls)).toEqual([]);
  expect(h.trashed).toEqual([]);
  await call(channel, 1, triple, "[]");
  expect((channel === "store:patch" ? store.patch : store.clear).mock.calls[0]!.slice(0, 2)).toEqual([{ id: 1 }, triple]);
  expect(h.trashed).toHaveLength(channel === "store:trash" ? 1 : 0);
});

it("lets any window read all but main's own documents", async () => {
  await call("store:read", 3, ["triples", "abc"], "null");
  expect(store.read).toHaveBeenCalledOnce();
  await expect(call("store:read", 1, ["connector"], "null")).rejects.toThrow("No window may open the connector document.");
});
