// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The one answer to "open this app", for the operator and for the Agent: the instance it runs in and
// when it is ready, or a named refusal. Electron-free.
// spec: docs/spec/application/windows.md#open

import type { Opening } from "@lib/orchestrator/instance-messages";
import type { AppMeta } from "@lib/windows";
import type { OrchestratorInstances } from "./orchestrator-instances";
import type { Opener, OpenRefusal, WindowManager } from "./window-manager";

export type OpenAnswer = { instance: string; ready: Promise<Opening> } | { refused: OpenRefusal };
export type OpenApp = (app: string, by: Opener) => Promise<OpenAnswer>;

export function createOpenApp(deps: {
  apps: readonly AppMeta[];
  manager: Pick<WindowManager, "openApp">;
  registry(): Pick<OrchestratorInstances, "instanceForWindow" | "opened">;
}): OpenApp {
  return async (app, by) => {
    if (!deps.apps.some(({ id }) => id === app)) return { refused: { code: "unknown_app", reason: `There is no app ${app}.` } };
    const answer = await deps.manager.openApp(app, { by });
    if ("refused" in answer) return answer;
    const instance = deps.registry().instanceForWindow(answer.window.windowId ?? "");
    if (!instance || instance.phase !== "live") return { refused: { code: "ended", reason: `${app} has ended; its window can open it again.` } };
    return { instance: instance.id, ready: deps.registry().opened(instance.id) };
  };
}
