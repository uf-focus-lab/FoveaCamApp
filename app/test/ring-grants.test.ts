// spec: docs/spec/orchestration/frame-surface.md#isolation
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GRANT_WAIT_MS, RingGrants } from "@lib/surface/ring-grants";
import type { ReaderAddon } from "@lib/surface/ring-reader";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const addon = { open: (name: string) => ({ name }), readInto: () => null, readSeqInto: () => null, close: () => {} } as ReaderAddon;

it("opens a granted ring and refuses any other by name", () => {
  const grants = new RingGrants(), reader = grants.reader(addon);
  expect(() => reader.open("/other")).toThrow("not granted the ring /other");
  grants.grant("/mine");
  expect(reader.open("/mine")).toEqual({ name: "/mine" });
});

it("holds messages in order until the named ring is granted, and at most a second", () => {
  const grants = new RingGrants(), ran: string[] = [];
  const take = grants.gate<string>((message) => (message.startsWith("/") ? message : undefined), (message) => void ran.push(message));
  take("first");
  take("/late");
  take("show late");
  expect(ran).toEqual(["first"]);
  grants.grant("/late");
  expect(ran).toEqual(["first", "/late", "show late"]);
  take("/never");
  take("/late");
  vi.advanceTimersByTime(GRANT_WAIT_MS);
  expect(ran.slice(3)).toEqual(["/never", "/late"]);
});
