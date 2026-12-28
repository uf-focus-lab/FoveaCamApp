// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Taking the L, C and R cameras: tried again for a while, and none kept unless all are there.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@lib/camera-config";
import { retryUntil, tripleOf } from "@orchestrator/registry";

describe("retryUntil", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("tries again until an attempt succeeds", async () => {
    let calls = 0;
    const found = retryUntil(async () => (++calls < 3 ? null : "ok"), { timeoutMs: 1000, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(199);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect([await found, calls]).toEqual(["ok", 3]);
    expect(await retryUntil(async () => "at once")).toBe("at once");
  });

  it("gives up once the time is over", async () => {
    const attempt = vi.fn(async () => null), found = retryUntil(attempt, { timeoutMs: 200, intervalMs: 50 });
    await vi.advanceTimersByTimeAsync(200);
    expect(await found).toBeNull();
    expect(attempt).toHaveBeenCalledTimes(5);
  });

  it("ends at once when aborted, and an attempt that throws ends it", async () => {
    const stop = new AbortController(), attempt = vi.fn(async () => null);
    const found = retryUntil(attempt, { signal: stop.signal });
    await vi.advanceTimersByTimeAsync(0);
    stop.abort();
    expect(await found).toBeNull();
    expect(await retryUntil(attempt, { signal: stop.signal })).toBeNull();
    expect(attempt).toHaveBeenCalledOnce();
    await expect(retryUntil(async () => { throw new Error("refused"); })).rejects.toThrow("refused");
  });
});

describe("the triple", () => {
  const lease = (serial: string) => ({ serial, release: vi.fn() });
  function match(roles: Record<string, Role>, absent: string[] = [], refusals: Record<string, string> = {}, unidentified: string[] = []) {
    const roleOf = new Map(Object.entries(roles)), leased = new Map(Object.keys(roles).filter(s => !absent.includes(s)).map(s => [s, lease(s)]));
    const triple = () => tripleOf(roleOf, leased, serial => refusals[serial] ?? [], () => unidentified);
    return { triple, released: () => [...leased.values()].filter(l => l.release.mock.calls.length === 1).map(l => l.serial) };
  }

  it("is one camera for each role; a second one with the same role is given back", () => {
    const { triple, released } = match({ A: "L", B: "L", C: "C", D: "R" });
    const { L, C, R } = triple()!;
    expect([L.serial, C.serial, R.serial]).toEqual(["A", "C", "D"]);
    expect(released()).toEqual(["B"]);
  });

  it("is none while a camera is missing, and nothing is kept", () => {
    const { triple, released } = match({ A: "L", C: "C", D: "R" }, ["D"]);
    expect(triple()).toBeNull();
    expect(released()).toEqual(["A", "C"]);
  });

  it("names why a missing camera was refused, and every camera nobody could identify", () => {
    const { triple, released } = match({ A: "L", C: "C", D: "R" }, ["D"], { A: "not this one", D: "Camera D was not set up" }, ["An unknown camera"]);
    expect(triple).toThrow(/^Camera D was not set up · An unknown camera$/);
    expect(released()).toEqual(["A", "C"]);
  });
});
