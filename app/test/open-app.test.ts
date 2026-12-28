// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it, vi } from "vitest";
import { APPS } from "@lib/windows";
import { createOpenApp } from "../electron/open-app";
import type { InstanceView } from "../electron/orchestrator-instances";
import type { ManagedWindow, WindowManager } from "../electron/window-manager";

const window = { windowId: "manual-control-1" } as ManagedWindow;
function opener(answer: Awaited<ReturnType<WindowManager["openApp"]>>, phase: InstanceView["phase"] = "live") {
  const openApp = vi.fn(async () => answer);
  const open = createOpenApp({
    apps: APPS, manager: { openApp },
    registry: () => ({
      instanceForWindow: (id) => id === window.windowId ? { id: "hw-3", phase } as InstanceView : null,
      opened: async () => ({ ready: false, reason: "No cameras" }),
    }),
  });
  return { open, openApp };
}

it("answers the instance the window runs in, and how its opening ends", async () => {
  const { open, openApp } = opener({ window });
  const answer = await open("manual-control", "agent");
  expect(openApp).toHaveBeenCalledWith("manual-control", { by: "agent" });
  expect(answer).toMatchObject({ instance: "hw-3" });
  expect(await (answer as { ready: Promise<unknown> }).ready).toEqual({ ready: false, reason: "No cameras" });
});

it("passes a refusal on by its name", async () => {
  const refused = { code: "busy" as const, reason: "recording in progress" };
  expect(await opener({ refused }).open("manual-control", "operator")).toEqual({ refused });
});

it("asks for no window when there is no such app", async () => {
  const { open, openApp } = opener({ window });
  expect(await open("nonsense", "agent")).toMatchObject({ refused: { code: "unknown_app" } });
  expect(openApp).not.toHaveBeenCalled();
});

it("names a window whose process has ended", async () => {
  expect(await opener({ window }, "dead").open("manual-control", "agent")).toMatchObject({ refused: { code: "ended" } });
});
