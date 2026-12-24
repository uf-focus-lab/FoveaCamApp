import { describe, expect, it, vi } from "vitest";
import { normalizeJumpMs, normalizeQuality, TOUR_PREFERENCES, tourJumps } from "@modules/multi-fovea/planner/jumps";
import { persistState } from "@orchestrator/persist-keys";

function fakeSession(state = { tour_jump_ms: 0, tour_quality: 1 }) {
  const watchers: ((key: string, value: unknown) => void)[] = [];
  const s = {
    state,
    setState<K extends keyof typeof state>(key: K, value: (typeof state)[K]) { state[key] = value; },
    onState(fn: (key: string, value: unknown) => void) { watchers.push(fn); },
    edit(key: keyof typeof state, value: number) { state[key] = value; for (const fn of watchers) fn(key, value); },
  };
  return s;
}

function fakeStore(saved: Record<string, unknown> = {}) {
  const store = {
    saved,
    async read(path: string[]) { expect(path).toEqual(TOUR_PREFERENCES); return { ...store.saved }; },
    async update(_path: string[], fields: Record<string, unknown>) { Object.assign(store.saved, fields); },
  };
  return store;
}

describe("multi-fovea tour jump", () => {
  it("is auto at 0 or anything not a positive number, and clamps quality to 0..1", () => {
    expect(tourJumps(0, 1)).toEqual({ jumpUs: 0, quality: 1 });
    expect(tourJumps(-3, 2)).toEqual({ jumpUs: 0, quality: 1 });
    expect(tourJumps(2.25, 0.5)).toEqual({ jumpUs: 2250, quality: 0.5 });
    expect(normalizeJumpMs(Number.NaN)).toBe(0);
    expect(normalizeQuality(-1)).toBe(0);
    expect(normalizeQuality("x")).toBe(1);
  });

  it("restores the saved jump and quality and saves the edits normalized, once", async () => {
    vi.useFakeTimers();
    const s = fakeSession();
    const store = fakeStore({ tour_jump_ms: 3, tour_quality: 0.4 });
    const update = vi.spyOn(store, "update");
    const persisted = persistState(s, store, TOUR_PREFERENCES, { tour_jump_ms: normalizeJumpMs, tour_quality: normalizeQuality });
    await persisted.load();
    expect(s.state).toEqual({ tour_jump_ms: 3, tour_quality: 0.4 });
    s.edit("tour_quality", 5);
    s.edit("tour_jump_ms", 0);
    expect(s.state).toEqual({ tour_jump_ms: 0, tour_quality: 1 });
    expect(update).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(update).toHaveBeenCalledTimes(1);
    expect(store.saved).toEqual({ tour_jump_ms: 0, tour_quality: 1 });
    vi.useRealTimers();
  });
});
