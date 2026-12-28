// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Which windows may take the keyboard.
import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { showing, trackForeground } from "../electron/foreground";

it.each([
  [true, false, "focused"],
  [true, true, "focused"],
  [false, false, "quiet"],
  [false, true, "focused"],
] as const)("active %s, full screen %s: %s", (active, fullscreen, how) => {
  expect(showing(active, { fullscreen })).toBe(how);
});

it("is active from an operator's launch, and in the background only as macOS or the launch says", () => {
  const app = new EventEmitter(), foreground = trackForeground(app, false);
  expect(foreground.active()).toBe(true);
  app.emit("did-resign-active");
  expect(foreground.active()).toBe(false);
  app.emit("did-become-active");
  expect(foreground.active()).toBe(true);
  expect(trackForeground(new EventEmitter(), true).active()).toBe(false);
});

it("comes forward when the operator asks from outside", () => {
  const app = new EventEmitter(), foreground = trackForeground(app, true);
  foreground.enter();
  expect(foreground.active()).toBe(true);
  app.emit("did-resign-active");
  expect(foreground.active()).toBe(false);
});
