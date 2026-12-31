// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import { exposureDetents, fromTrack, toTrack } from "@src/components/exposure-scale";
import { cameraOf, differs, nextStop, swallowPress } from "@src/components/tile-menu";

describe("the camera of a tile", () => {
  it("is in the id of its pipe", () => {
    expect(cameraOf({ kind: "pipe", id: "camera/123/convert" })).toBe("123");
    expect(cameraOf({ kind: "pipe", id: "camera/123/undistort/fovea/2" })).toBe("123");
  });
  it("is none for a picture of several cameras, or of no pipe", () => {
    expect(cameraOf({ kind: "pipe", id: "stereo/composite" })).toBeNull();
    expect(cameraOf(undefined)).toBeNull();
  });
});

it("Up and Down go around the stops, and enter at either end", () => {
  expect([nextStop(3, -1, "ArrowDown"), nextStop(3, 2, "ArrowDown")]).toEqual([0, 0]);
  expect([nextStop(3, -1, "ArrowUp"), nextStop(3, 0, "ArrowUp"), nextStop(3, 2, "ArrowUp")]).toEqual([2, 2, 1]);
  expect([nextStop(3, 1, "ArrowLeft"), nextStop(0, -1, "ArrowDown")]).toEqual([null, null]);
});

describe("the other fovea differs", () => {
  const than = (value: number, auto: "Off" | "Continuous" = "Off") => ({ other: { role: "R" as const, value, auto } });
  it("in who sets it, or in a value nobody but the operator set", () => {
    expect(differs("exposure", { value: 4400, auto: "Off", ...than(8330) })).toBe(true);
    expect(differs("gain", { value: 3, auto: "Off", ...than(3, "Continuous") })).toBe(true);
    expect(differs("gain", { value: 3, auto: "Continuous", ...than(9, "Continuous") })).toBe(false);
  });
  it("by a share of the exposure, however long the range", () => {
    expect([differs("exposure", { value: 100, auto: "Off", ...than(110) }), differs("exposure", { value: 4400, auto: "Off", ...than(4402) })]).toEqual([true, false]);
  });
  it("never when an edit does not set it", () => {
    expect(differs("gain", { value: 3, auto: "Off", other: null })).toBe(false);
  });
});

describe("the press that closes the menu", () => {
  const PRESS = ["pointerdown", "mousedown"], REST = ["pointerup", "mouseup", "auxclick", "contextmenu", "click"];
  function page(outside: boolean) {
    const target = new EventTarget(), reached: string[] = [], stop = swallowPress(target, () => outside);
    /** The control listens last, as it does below the window. */
    const send = (types: string[]) => types.forEach((type) => {
      const control = () => reached.push(type);
      target.addEventListener(type, control);
      target.dispatchEvent(new Event(type, { cancelable: true }));
      target.removeEventListener(type, control);
    });
    return { reached, stop, send };
  }

  it.each([["as the button goes down", [...PRESS, "contextmenu", "pointerup", "mouseup", "auxclick"]],
    ["as it comes up", [...PRESS, "pointerup", "mouseup", "auxclick", "contextmenu"]],
    ["never", [...PRESS, "pointerup", "mouseup", "click"]]])("reaches no control when the system asks for a menu %s", (_, types) => {
    const { reached, stop, send } = page(true);
    send(types.slice(0, 3));
    stop(); // the menu has closed
    send(types.slice(3));
    expect(reached.filter((type) => !["pointerup", "mouseup"].includes(type))).toEqual([]);
  });
  it.each(["pointerup", "pointercancel"])("lets the next press through after a %s", (end) => {
    vi.useFakeTimers();
    const { reached, stop, send } = page(true);
    send([...PRESS, end]);
    stop();
    vi.runAllTimers();
    vi.useRealTimers();
    reached.length = 0;
    send([...PRESS, "contextmenu", "click"]);
    expect(reached).toEqual([...PRESS, "contextmenu", "click"]);
  });
  it("leaves a press inside alone", () => {
    const { reached, send } = page(false);
    send([...PRESS, ...REST]);
    expect(reached).toEqual([...PRESS, ...REST]);
  });
});

describe("exposure on a slider", () => {
  it("snaps to flicker periods and decades in range, as whole µs", () => {
    expect(exposureDetents({ min: 100, max: 17_000 }).map(fromTrack).sort((a, b) => a - b))
      .toEqual([100, 1000, 8333, 10_000, 16_667]);
    expect(exposureDetents({ min: 5, max: 5 })).toEqual([]);
  });
  it("comes back from the track unchanged", () => {
    for (const us of [20, 137, 16_667, 29_999]) expect(fromTrack(toTrack(us))).toBe(us);
  });
});
