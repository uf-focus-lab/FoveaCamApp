// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Which window may do what on the session channel. A window can call only what its own
// UI needs: what the table does not name is refused. Reads (subscriptions,
// frames) are open to every window that has a channel. Main names the caller.
// spec: docs/spec/application/windows.md#session-access
import { AgentError } from "@lib/agent/types";
import type { WindowCaller } from "@lib/orchestrator/instance-messages";
import { appById, type WindowClass } from "@lib/windows";
import { report } from "./diagnostics.js";

type Grant = {
  commands?: "all" | readonly string[];
  /** May write the session's state, and open it again when its opening failed. */
  write?: true;
};

const READ_PIPES: Grant = { commands: ["connectPipe", "disconnectPipe"] };
const READ_PERF: Grant = { commands: ["perfSnapshot"] };

/** `ownApp` is the session of the app window itself, or of the app that owns a debug window. */
export const SESSION_ACCESS: Partial<Record<WindowClass, Record<string, Grant>>> = {
  app: {
    ownApp: { commands: "all", write: true },
    controller: { commands: ["connect", "disconnect", "enable"] },
    cameras: { commands: ["cameraValues", "setCameraValue", "setFoveaSync"] },
    pipes: READ_PIPES,
    system: READ_PERF,
  },
  debug: {
    ownApp: {
      commands: [
        "captureShot", "getCapturePreview", "saveCapture", "discardCapture",
        "getDecoderInspection", "saveDecoderInspection",
      ],
    },
    pipes: READ_PIPES,
    system: READ_PERF,
  },
  projection: { pipes: READ_PIPES, system: READ_PERF },
  profiler: { system: READ_PERF },
  config: {
    controller: { commands: ["refreshStore", "restoreStore", "formatStore", "reassignCamera", "readRecord"] },
    system: READ_PERF,
  },
};

export type SessionAction = { command: string } | { write: string } | "reopen";

/** Throws `not_permitted` for an action the caller's window may not take. */
export type Permit = (session: string, action: SessionAction) => void;

export function mayAct(caller: WindowCaller | null | undefined, session: string, action: SessionAction): boolean {
  const table = caller ? SESSION_ACCESS[caller.class] : undefined;
  const own = caller?.app ? appById(caller.app)?.session : undefined;
  const key = session === own ? "ownApp" : session;
  const grant = table && Object.hasOwn(table, key) && (key !== "ownApp" || session === own) ? table[key] : undefined;
  if (!grant) return false;
  if (action === "reopen" || "write" in action) return !!grant.write;
  return grant.commands === "all" || !!grant.commands?.includes(action.command);
}

const reported = new Set<string>();

export const permitFor = (caller: WindowCaller | null | undefined): Permit => (session, action) => {
  if (mayAct(caller, session, action)) return;
  const what = action === "reopen" ? `reopen ${session}`
    : "write" in action ? `write ${session}.${action.write}` : `call ${session}.${action.command}`;
  const message = `The ${caller?.class ?? "unknown"} window may not ${what}.`;
  if (!reported.has(message)) {
    reported.add(message);
    report("access", `not_permitted: ${message}`);
  }
  throw new AgentError("not_permitted", message, 403);
};

/** Whether an event, which has no answer to carry the refusal, may go on. */
export function permitted(permit: Permit | undefined, session: string, action: SessionAction): boolean {
  try {
    permit?.(session, action);
    return true;
  } catch {
    return false;
  }
}
