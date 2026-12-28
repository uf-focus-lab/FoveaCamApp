// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Whether FoveaCam is the app the operator works in, and how a window shows then. Electron-free.
// spec: docs/spec/application/windows.md#focus

export interface Foreground {
  active(): boolean;
  /** `work` is the operator's own act from outside (the launch, the Dock, a file): its windows ask for the front. */
  ask<T>(work: () => T | Promise<T>): Promise<T>;
}

/** **FoveaCam is active only on the system's word**, so a launch that never came forward stays quiet.
 *  Only macOS gives it (`tells`); elsewhere FoveaCam counts as active. */
export function trackForeground(
  app: { on(event: "did-become-active" | "did-resign-active", listener: () => void): unknown },
  tells: boolean,
): Foreground {
  let active = !tells, asking = 0;
  if (tells) {
    app.on("did-become-active", () => { active = true; });
    app.on("did-resign-active", () => { active = false; });
  }
  return {
    active: () => active || asking > 0,
    async ask(work) {
      asking++;
      try { return await work(); } finally { asking--; }
    },
  };
}

/** **A window opened while FoveaCam is not the active app shows without taking focus**, except a
 *  full-screen one: macOS moves to its space. `quiet`: created hidden, then `showInactive`. */
export function showing(active: boolean, { fullscreen = false } = {}): "focused" | "quiet" {
  return active || fullscreen ? "focused" : "quiet";
}
