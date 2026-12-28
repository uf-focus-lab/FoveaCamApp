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

it("is active only on the system's word", () => {
  const app = new EventEmitter(), foreground = trackForeground(app, true);
  expect(foreground.active()).toBe(false);
  app.emit("did-become-active");
  expect(foreground.active()).toBe(true);
  app.emit("did-resign-active");
  expect(foreground.active()).toBe(false);
  expect(trackForeground(new EventEmitter(), false).active()).toBe(true);
});

it("asks for the front only during the operator's own act, also one that fails", async () => {
  const foreground = trackForeground(new EventEmitter(), true);
  let after!: () => void;
  const launch = foreground.ask(() => new Promise<void>((done) => { after = done; }));
  expect(foreground.active()).toBe(true);
  after();
  await launch;
  expect(foreground.active()).toBe(false);
  await expect(foreground.ask(() => { throw new Error("no window"); })).rejects.toThrow("no window");
  expect(foreground.active()).toBe(false);
});
