import { describe, expect, it, vi } from "vitest";
import { quickCaptureShortcut } from "@lib/quick-capture-shortcut";

describe("quick capture shortcut", () => {
  it.each(["ctrlKey", "metaKey"] as const)("consumes %s Shift-S once before ordinary capture listeners", (modifier) => {
    const save = vi.fn();
    const event = { key: "S", ctrlKey: false, metaKey: false, altKey: false, shiftKey: true, repeat: false,
      preventDefault: vi.fn(), stopImmediatePropagation: vi.fn(), [modifier]: true };
    expect(quickCaptureShortcut(event, save)).toBe(true);
    expect(save).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce(); expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
    event.repeat = true;
    expect(quickCaptureShortcut(event, save)).toBe(true); expect(save).toHaveBeenCalledOnce();
  });
  it.each([
    { ctrlKey: true, shiftKey: false },
    { metaKey: true, shiftKey: false },
    { ctrlKey: true, shiftKey: true, altKey: true },
    { metaKey: true, shiftKey: true, altKey: true },
    { shiftKey: true },
    { ctrlKey: true, shiftKey: true, key: "x" },
  ])("leaves other shortcuts untouched: %j", (patch) => {
    const save = vi.fn();
    const event = { key: "s", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false,
      preventDefault: vi.fn(), stopImmediatePropagation: vi.fn(), ...patch };
    expect(quickCaptureShortcut(event, save)).toBe(false);
    expect(save).not.toHaveBeenCalled(); expect(event.preventDefault).not.toHaveBeenCalled(); expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
  });
});
