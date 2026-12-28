// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Whether FoveaCam is the app the operator works in, and how a window shows then. Electron-free.
// spec: docs/spec/application/windows.md#focus

export interface Foreground {
  active(): boolean;
  /** The operator asked for FoveaCam from outside: the Dock, a file, a second launch. */
  enter(): void;
}

/** macOS tells; elsewhere FoveaCam counts as active. A launch is the operator's act,
 *  unless it says that it stays in the `background`. */
export function trackForeground(
  app: { on(event: "did-become-active" | "did-resign-active", listener: () => void): unknown },
  background: boolean,
): Foreground {
  let active = !background;
  app.on("did-become-active", () => { active = true; });
  app.on("did-resign-active", () => { active = false; });
  return { active: () => active, enter: () => { active = true; } };
}

/** **A window opened while FoveaCam is not the active app shows without taking focus**, except a
 *  full-screen one: macOS moves to its space. `quiet`: created hidden, then `showInactive`. */
export function showing(active: boolean, { fullscreen = false } = {}): "focused" | "quiet" {
  return active || fullscreen ? "focused" : "quiet";
}
