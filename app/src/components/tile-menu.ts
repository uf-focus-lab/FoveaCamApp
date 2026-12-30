// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What the menu of a tile shows beside its info, and how the keys move in it.
// spec: docs/spec/application/camera-controls.md#tile-menu

import type { Component, InjectionKey } from "vue";
import type { PaneSource } from "@lib/projection/descriptor";

/** The control rows for a camera (prop `serial`). Only a window that may set cameras provides them. */
export const CAMERA_ROWS: InjectionKey<Component> = Symbol("camera rows");

/** The camera whose picture this is; null for one made of several, or of none. */
export function cameraOf(source: PaneSource | undefined): string | null {
  return source?.kind === "pipe" ? /^camera\/([^/]+)\//.exec(source.id)?.[1] ?? null : null;
}

/** The stop that Up or Down goes to from `at` (-1: none yet), around the ends; null for another key. */
export function nextStop(count: number, at: number, key: string): number | null {
  if (!count || (key !== "ArrowDown" && key !== "ArrowUp")) return null;
  if (key === "ArrowDown") return (at + 1) % count;
  return at <= 0 ? count - 1 : at - 1;
}
