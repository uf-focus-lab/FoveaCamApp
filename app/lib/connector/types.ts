// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The connector's wire messages, command lists, faults, settings and UI state.
// spec: docs/spec/orchestration/connector.md

import type { JsonSchema } from "../agent/types.js";

export const CONNECTOR_PATH = "/connect";
/** The app's own provider for the calibration target on the TeleCanvas display. */
export const TARGET_PROVIDER = "target";
/** The log name of every HTTP client. */
export const AGENT_NAME = "agent";
/** The log name of a command run from the app's own windows. */
export const USER_NAME = "user";
export const DEFAULT_ACK_MS = 2_000;
export const DEFAULT_DONE_MS = 60_000;

/** One command as its provider lists it, under its local name. */
export interface ConnectorCommand {
  name: string;
  description?: string;
  /** Checked before the call reaches the provider; omit to accept anything. */
  args?: JsonSchema;
  /** Documentation only; results are not checked. */
  result?: JsonSchema;
  /** null = callable now; otherwise the reason it is not. */
  unavailable: string | null;
  /** It moves hardware, so a UI asks before it runs one. Default false. */
  moves?: boolean;
  /** Its call stays open as long as its caller wants, and several run at a time. Default false. */
  open?: boolean;
}

/** A provider's whole list; empty once the provider leaves. */
export interface CommandList {
  /** Session or accessory name; commands are called as `<peer>.<command>`. */
  peer: string;
  list: ConnectorCommand[];
}

export type ConnectorFaultCode =
  | "unknown_command" | "unavailable" | "invalid_args" | "busy" | "no_ack" | "timeout"
  | "cancelled" | "peer_gone" | "app_closed" | "bad_message" | "bad_name" | "failed";

/** `code` is a `ConnectorFaultCode` or the handler's own code. */
export interface ConnectorFault {
  code: string;
  message: string;
}

export class ConnectorError extends Error implements ConnectorFault {
  constructor(readonly code: ConnectorFaultCode | (string & {}), message: string) {
    super(message);
    this.name = "ConnectorError";
  }
}

export function connectorError(error: unknown): ConnectorError {
  if (error instanceof ConnectorError) return error;
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return new ConnectorError(typeof code === "string" ? code : "failed", typeof message === "string" ? message : String(error));
}

/** One JSON object per WebSocket message; both directions use the same set. */
export type ConnectorMessage =
  | { type: "hello"; name: string; kind: string }
  | ({ type: "commands" } & CommandList)
  | CallMessage
  /** A message that belongs to no call was refused. */
  | ({ type: "error"; id: null } & ConnectorFault);

export type CallMessage =
  /** `by`, the caller, reaches app sessions only; what an accessory writes there is ignored. */
  | { type: "invoke"; id: number; command: string; args?: unknown; ackMs?: number; doneMs?: number; by?: Caller }
  /** The provider has the call and its handler has started. */
  | { type: "ack"; id: number }
  | { type: "cancel"; id: number }
  | { type: "progress"; id: number; value: unknown }
  | { type: "done"; id: number; value: unknown }
  | ({ type: "error"; id: number } & ConnectorFault);

/** Main ↔ app process. `session` is the sender or receiver; null reaches the whole app. */
export interface AppConnectorMessage {
  type: "connector";
  session: string | null;
  message: ConnectorMessage;
}

/** Who calls. Only its kind makes a caller the operator or the Agent, never its name. */
export interface Caller { readonly kind: "operator" | "agent" | "peer"; readonly name: string }

export interface InvokeOptions {
  /** Request to acknowledgement; default 2 s. */
  ackMs?: number;
  /** Acknowledgement to completion; default 60 s, 0 = no limit. */
  doneMs?: number;
  signal?: AbortSignal;
  onAck?(): void;
  onProgress?(value: unknown): void;
  /** Set by the app where it calls for its operator or the Agent; any other caller is a peer. */
  as?: "operator" | "agent";
  /** Set by the dispatcher for an app session. */
  by?: Caller;
}

/** A call whose two answers are awaited apart; both reject with the same `ConnectorError`. */
export interface PendingCall<R = unknown> {
  /** The handler has started. Rejects when the call failed before that. */
  acked: Promise<void>;
  done: Promise<R>;
  cancel(): void;
}

/** What a command handler receives beside its arguments. */
export interface CallContext {
  by?: Caller;
  /** Aborted when the caller cancels or leaves, or when the call ran out of time. */
  signal: AbortSignal;
  progress(value: unknown): void;
}

/** A session's view of the connector (`session.connectors`). */
export interface SessionConnectors {
  /** Call `<peer>.<command>` and wait for its completion; rejects with a `ConnectorError`. */
  invoke<R = unknown>(command: string, args?: unknown, options?: InvokeOptions): Promise<R>;
  /** The same call, for a caller that acts between acknowledgement and completion. */
  request<R = unknown>(command: string, args?: unknown, options?: InvokeOptions): PendingCall<R>;
  /** Accessories and their current command lists. */
  peers(): readonly CommandList[];
  /** Fires after any accessory's list changed. */
  onPeers(listener: (peers: readonly CommandList[]) => void): () => void;
}

export interface ConnectorConfig {
  enabled: boolean;
  /** `local` = this Mac only (127.0.0.1); `lan` = every interface (0.0.0.0). */
  scope: "local" | "lan";
  port: number;
  /** Peers the app connects to, as WebSocket URLs (`dialUrl`). */
  dial: string[];
}

export const DEFAULT_CONNECTOR_CONFIG: ConnectorConfig = { enabled: false, scope: "local", port: 17420, dial: [] };

export type ConnectorActivity = "disabled" | "idle" | "active";

export type CommandSummary = Pick<ConnectorCommand, "name" | "description" | "unavailable" | "moves"> & {
  /** Callable without arguments. */
  runnable: boolean;
};

export interface ConnectorPeer {
  name: string;
  kind: string;
  address: string;
  connectedAt: number;
  /** The URL the app dialled to reach it; null = it connected by itself. */
  dial: string | null;
  commands: CommandSummary[];
}

/** One peer the app connects to. */
export interface ConnectorDial {
  url: string;
  /** `settings`: the connector's own list. `telecanvas`: the TeleCanvas server. */
  owner: "settings" | "telecanvas";
  /** `idle`: the connector is off. `error` stays while it tries again. */
  state: "idle" | "connecting" | "connected" | "error";
  /** `unreachable`, `not_a_connector`, `no_hello`, `bad_name`, `replaced` or `closed`. */
  fault: ConnectorFault | null;
  /** The connected peer's name. */
  name: string | null;
}

/** Everything the titlebar item and its popup show; pushed whole on change. */
export interface ConnectorState {
  config: ConnectorConfig;
  activity: ConnectorActivity;
  /** Code access is on: whoever has the token can run JavaScript, patches and hooks. */
  code: boolean;
  /** Last message, HTTP request or logged operation, epoch ms. */
  lastTrafficAt: number | null;
  /** WebSocket URLs an accessory can use; empty while disabled. */
  urls: string[];
  /** Why the listener is not running although enabled. */
  error: string | null;
  peers: ConnectorPeer[];
  dials: ConnectorDial[];
  apps: { name: string; commands: CommandSummary[] }[];
}

export interface Operation {
  seq: number;
  /** Start, epoch ms. */
  t: number;
  /** Accessory name, session name, `agent` (HTTP) or `user` (this app's popup). */
  who: string;
  /** `<provider>.<command>`, or an Agent operation such as `agent:execute`. */
  command: string;
  /** Values over 4 KiB of JSON are replaced by `{ omittedBytes }`. */
  args: unknown;
  /** `sent` until the provider acknowledges, `acked` while the handler runs. */
  status: "sent" | "acked" | "done" | "error";
  /** Request to acknowledgement. */
  ackedAfterMs?: number;
  progress?: unknown;
  result?: unknown;
  error?: ConnectorFault;
  /** Request to completion. */
  durationMs?: number;
}
