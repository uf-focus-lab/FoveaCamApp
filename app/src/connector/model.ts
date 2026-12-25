// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// What the titlebar item, its popup and the log window show, as plain functions.
// spec: docs/spec/application/shared-ui.md#connector

import { DEFAULT_CONNECTOR_CONFIG, type CommandSummary, type ConnectorDial, type ConnectorState, type Operation } from "@lib/connector/types";
import { LOG_CAPACITY } from "@lib/connector/log";
import type { Status } from "@src/ui/status";

export const NO_CONNECTOR: ConnectorState = {
  config: DEFAULT_CONNECTOR_CONFIG, activity: "disabled", lastTrafficAt: null, urls: [], error: null, peers: [], dials: [], apps: [],
};

export interface PlugGlyph {
  plug: "hollow" | "solid";
  /** `count`: that many peers. `dot`: Agent traffic only. `fault`: the last settings did not take. */
  mark: "none" | "count" | "dot" | "fault";
  title: string;
}

export function plugGlyph({ activity, error, peers, urls }: ConnectorState): PlugGlyph {
  if (error) return { plug: activity === "disabled" ? "hollow" : "solid", mark: "fault", title: `Connector · ${error}` };
  if (activity === "disabled") return { plug: "hollow", mark: "none", title: "Connector · off" };
  const address = urls[0] ?? "";
  if (activity === "idle") return { plug: "solid", mark: "none", title: `Connector · idle · ${address}` };
  const who = peers.length ? peers.map(peer => peer.name).join(", ") : "agent";
  return { plug: "solid", mark: peers.length ? "count" : "dot", title: `Connector · ${who} · ${address}` };
}

export interface ConnectUrl {
  host: string;
  /** With port 0 it starts with the port that was picked. */
  path: string;
}

/** The parts around the port field of each address; the predicted one while off. */
export function connectUrls({ urls, config }: Pick<ConnectorState, "urls" | "config">): ConnectUrl[] {
  if (!urls.length) return [{ host: config.scope === "local" ? "127.0.0.1" : "0.0.0.0", path: "/connect" }];
  return urls.map(url => {
    const { hostname, port, pathname } = new URL(url);
    return { host: hostname, path: (config.port === 0 ? port : "") + pathname };
  });
}

/** An entry with a known `seq` replaces the earlier one; the newest `LOG_CAPACITY` are kept. */
export function mergeOperations(log: readonly Operation[], batch: readonly Operation[]): Operation[] {
  if (!batch.length) return log as Operation[];
  const merged = new Map(log.map(operation => [operation.seq, operation]));
  for (const operation of batch) merged.set(operation.seq, operation);
  return [...merged.values()].sort((a, b) => a.seq - b.seq).slice(-LOG_CAPACITY);
}

export const involves = ({ who, command }: Operation, name: string) => who === name || command.startsWith(name + ".");

export function lastOperationOf(log: readonly Operation[], name: string): Operation | undefined {
  return log.findLast(operation => involves(operation, name));
}

/** That operation from one participant's side: `→` it called, `←` it was called. */
export function seenBy({ who, command }: Operation, name: string): { arrow: "→" | "←"; command: string } {
  return who === name ? { arrow: "→", command } : { arrow: "←", command: command.slice(name.length + 1) };
}

/** Everyone the log can be filtered by: providers now connected, then callers seen. */
export function participants({ apps, peers }: ConnectorState, log: readonly Operation[]): string[] {
  return [...new Set([...peers, ...apps].map(({ name }) => name).concat(log.map(({ who }) => who)))];
}

export interface CommandGroup {
  owner: string;
  peer: boolean;
  commands: { id: string; name: string; title: string; available: boolean; runnable: boolean; moves: boolean }[];
}

export function commandGroups({ apps, peers }: ConnectorState): CommandGroup[] {
  const group = (peer: boolean) => ({ name: owner, commands }: { name: string; commands: CommandSummary[] }): CommandGroup => ({
    owner, peer,
    commands: commands.map(({ name, description, unavailable, runnable, moves = false }) => ({
      id: `${owner}.${name}`, name, title: unavailable ?? description ?? "", available: unavailable === null, runnable, moves,
    })),
  });
  return [...apps.map(group(false)), ...peers.map(group(true))].filter(({ commands }) => commands.length);
}

/** Not settled: sent, or acknowledged and still working. */
export const isRunning = ({ status }: Pick<Operation, "status">) => status === "sent" || status === "acked";

/** Refused as busy: it ran nothing, worth a retry. Cancelled or stopped: someone wanted it so. */
const NO_FAULT: Record<string, Status> = { busy: "warning", cancelled: "idle", stopped: "idle" };
export function operationStatus({ status, error }: Pick<Operation, "status" | "error">): Status {
  if (isRunning({ status })) return "pending";
  return status === "done" ? "ok" : NO_FAULT[error?.code ?? ""] ?? "fault";
}

/** A dial that tries again is degraded; one that gave its name away has stopped. */
export function dialStatus({ state, fault }: ConnectorDial): Status {
  if (state === "error") return fault?.code === "replaced" ? "fault" : "warning";
  return state === "connecting" ? "pending" : state === "connected" ? "ok" : "idle";
}

/** Agent operations and dials are logged but are no commands, so main cannot cancel them. */
export const stoppable = ({ status, command }: Pick<Operation, "status" | "command">) => isRunning({ status }) && !/^(agent|connector):/.test(command);

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : formatElapsed(ms);
}

/** Whole seconds, for a call still running. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} m`;
}

export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} m`;
  return `${Math.floor(s / 3600)} h`;
}
