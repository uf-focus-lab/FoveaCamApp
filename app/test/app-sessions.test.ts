// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { APPS } from "@lib/windows";
import { buildAppSession } from "@orchestrator/app-sessions";
import { Hub, ServerSession } from "@orchestrator/runtime";

it.each(APPS.filter((app) => app.session))("$id has its session as soon as it is asked: no message can come first", ({ id, session }) => {
  const built = buildAppSession(id)!;
  expect(built.session).toBeInstanceOf(ServerSession);
  expect(built.session.name).toBe(session);
});

it("a process without an app's name does not start", () => {
  expect(() => buildAppSession(undefined)).toThrow("no app");
  expect(() => buildAppSession("toString")).toThrow("unknown app, toString");
  expect(buildAppSession("playground")).toBeNull();
});

it("another app's session is refused by name", () => {
  const hub = new Hub("mirror-link");
  expect(() => hub.agentSession("liveview")).toThrow(expect.objectContaining({ code: "not_this_app", message: "liveview is not open: this process serves mirror-link" }));
  expect(() => hub.agentSession("nonsense")).toThrow(expect.objectContaining({ code: "unknown_session" }));
});
