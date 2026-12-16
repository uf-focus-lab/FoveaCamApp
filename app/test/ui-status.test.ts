import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStatus } from "@src/composables/useStatus";

const status = useStatus();

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const source of ["session", "capture", "viewer"]) status.clear(source);
  vi.useRealTimers();
});

describe("useStatus", () => {
  it("a fault outranks a newer notice and stays until its source clears it", () => {
    status.set({ level: "fault", text: "Camera lost", source: "session" });
    status.set({ level: "ok", text: "Saved", source: "capture" });
    expect(status.current.value?.text).toBe("Camera lost");
    vi.advanceTimersByTime(60_000);
    expect(status.current.value?.text).toBe("Camera lost");
    status.clear("session");
    expect(status.current.value).toBeNull();
  });

  it("notices expire, and the newest one shows", () => {
    status.set({ level: "ok", text: "Saved", source: "capture" });
    status.set({ level: "warning", text: "Layout reset", source: "viewer" });
    expect(status.current.value?.text).toBe("Layout reset");
    vi.advanceTimersByTime(4000);
    expect(status.current.value).toBeNull();
  });

  it("a source replaces its own entry", () => {
    status.set({ level: "pending", text: "Saving", source: "capture" });
    status.set({ level: "ok", text: "Saved", source: "capture" });
    expect(status.current.value).toEqual({ level: "ok", text: "Saved", source: "capture" });
  });

  it("a pending entry does not expire", () => {
    status.set({ level: "pending", text: "Saving", source: "capture" });
    vi.advanceTimersByTime(60_000);
    expect(status.current.value?.text).toBe("Saving");
  });
});
