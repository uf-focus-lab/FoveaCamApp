// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Every message between MAIN and an app's orchestrator instance, both ways.
// spec: docs/spec/application/windows.md#instances

import type { AgentOperation } from "../agent/types.js";
import type { AppConnectorMessage } from "../connector/types.js";
import type { WindowClass } from "../windows.js";
import type { CameraInfo } from "./contracts.js";
import type { StoreClientMessage, StoreServerMessage } from "../store-client.js";

/** In the order they pass. `request`: from MAIN's `shutdown` to the teardown's start; `reap`:
 *  from the ack to MAIN's SIGTERM; `exit`: from there to the end of the process. MAIN times
 *  these three: what an instance sends as it exits is lost. */
export type TeardownStep = "request" | "mirrors" | "sessions" | "cameras" | "reap" | "exit";

/** `requested`: MAIN asked, and gets an ack if the hardware is safe.
 *  `terminated` (a SIGTERM without that request) and `uncaught` never ack. */
export type TeardownCause = "requested" | "terminated" | "uncaught";

export type StepOutcome =
  /** mirrors: the disable was acknowledged, or nothing was armed. */
  | "disarmed"
  /** mirrors: no acknowledged disable. */
  | "not-disarmed"
  /** sessions: every camera-owning session finished its teardown. */
  | "drained"
  /** cameras: every camera is closed. */
  | "released"
  /** cameras: this instance was never granted the hardware. */
  | "never-held"
  /** request, reap, exit: only how long it took. */
  | "over"
  | "timed-out"
  | "failed";

export const SAFE_OUTCOMES: ReadonlySet<StepOutcome> = new Set(["disarmed", "drained", "released", "never-held", "over"]);

export type TeardownEvent =
  | { at: "begin"; cause: TeardownCause }
  | { at: "step"; step: TeardownStep }
  | { at: "done"; step: TeardownStep; outcome: StepOutcome; ms: number; detail?: string }
  /** The ack follows; the instance's `Date.now()`. */
  | { at: "acking"; epochMs: number };

export type AgentResultMessage =
  | { type: "agent:result"; id: number; ok: true; value: unknown }
  | { type: "agent:result"; id: number; ok: false; error: { code: string; message: string; status: number } };

/** Who holds a channel, from main's own window table. `app` is the app a window shows,
 *  or the one that owns it. */
export type WindowCaller = { class: WindowClass; app?: string };

export type MainToInstance =
  /** Disarm, drain, release, then ack with `quiesced`. `unlessBusy`: answer `busy` instead, and
   *  touch nothing, while a session is in the middle of something. */
  | { type: "shutdown"; unlessBusy?: true }
  /** The previous instance released the devices. */
  | { type: "hardware-clear" }
  | { type: "window:closed"; windowId: string }
  /** Carries one MessagePort: a window's channel. */
  | { type: "channel:connect"; windowId: string | null; caller: WindowCaller | null }
  | { type: "agent:request"; id: number; operation: AgentOperation }
  | AppConnectorMessage
  | StoreServerMessage;

/** What each connected camera said it is, by the device id Aravis lists. */
export type CameraIdentities = Record<string, CameraInfo>;
/** Sent whenever a listing changed them; MAIN keeps the last. */
export type CameraIdentitiesMessage = { type: "camera:identities"; identities: CameraIdentities };

/** How the opening of the app ended; one that failed may be tried again and tell anew. */
export type Opening = { ready: true } | { ready: false; reason: string };

export type InstanceToMain =
  | ({ type: "opening" } & Opening)
  /** The clean-exit ack: mirrors disarmed and cameras closed. */
  | { type: "quiesced" }
  /** It does not end: why. */
  | { type: "busy"; reason: string }
  /** Mirrors disarmed, a recording still finalizing. */
  | { type: "finalizing" }
  | { type: "teardown"; event: TeardownEvent }
  /** The controller port in use, for the janitor. */
  | { type: "controller:port"; path: string | null }
  | CameraIdentitiesMessage
  /** Opens the viewer on the finished recording. */
  | { type: "recording:finished"; path: string }
  | AgentResultMessage
  | AppConnectorMessage
  | StoreClientMessage;
