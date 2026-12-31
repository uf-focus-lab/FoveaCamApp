// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What the menu of a tile shows beside its info, and how the keys move in it.
// spec: docs/spec/application/camera-controls.md#tile-menu

import type { Component, InjectionKey } from "vue";
import type { CameraValue, CameraValueKey } from "@lib/orchestrator/camera-contract";
import type { PaneSource } from "@lib/projection/descriptor";

/** The control rows for a camera (prop `serial`). Only a window that may set cameras provides them. */
export const CAMERA_ROWS: InjectionKey<Component> = Symbol("camera rows");

/** The camera whose picture this is; null for one made of several, or of none. */
export function cameraOf(source: PaneSource | undefined): string | null {
  return source?.kind === "pipe" ? /^camera\/([^/]+)\//.exec(source.id)?.[1] ?? null : null;
}

/** Nearer than the eye or the steps of a camera can tell: 1 % of an exposure, 0.1 dB of gain. */
const near = (key: CameraValueKey, a: number, b: number) =>
  key === "exposure" ? Math.abs(a - b) <= 0.01 * Math.max(a, b) : Math.abs(a - b) <= 0.1;

/** Whether the other fovea, which the next edit sets as well, now has something else. */
export function differs(key: CameraValueKey, { value, auto, other }: Pick<CameraValue, "value" | "auto" | "other">): boolean {
  if (!other) return false;
  const mode = auto ?? "Off";
  return mode !== (other.auto ?? "Off") || mode === "Off" && !near(key, value, other.value);
}

/** The stop that Up or Down goes to from `at` (-1: none yet), around the ends; null for another key. */
export function nextStop(count: number, at: number, key: string): number | null {
  if (!count || (key !== "ArrowDown" && key !== "ArrowUp")) return null;
  if (key === "ArrowDown") return (at + 1) % count;
  return at <= 0 ? count - 1 : at - 1;
}

/** While on, a press `outside`, with any button, reaches nothing: it steers no mirror, presses no
 *  button and resets no slider. What follows from the press is caught until its button is up or the system cancels it. */
export function swallowPress(page: EventTarget, outside: (event: Event) => boolean): () => void {
  const FOLLOWS = ["click", "auxclick", "contextmenu"], ENDS = ["pointerup", "pointercancel"], FIRST = { capture: true };
  const stop = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  function press(event: Event) {
    if (!outside(event)) return;
    event.stopImmediatePropagation(); // its default stays: it closes the menu
    if (event.type !== "pointerdown") return;
    for (const type of FOLLOWS) page.addEventListener(type, stop, FIRST);
    const over = () => {
      for (const type of ENDS) page.removeEventListener(type, over, FIRST);
      setTimeout(() => { for (const type of FOLLOWS) page.removeEventListener(type, stop, FIRST); });
    };
    for (const type of ENDS) page.addEventListener(type, over, FIRST);
  }
  page.addEventListener("pointerdown", press, FIRST);
  page.addEventListener("mousedown", press, FIRST);
  return () => {
    page.removeEventListener("pointerdown", press, FIRST);
    page.removeEventListener("mousedown", press, FIRST);
  };
}
