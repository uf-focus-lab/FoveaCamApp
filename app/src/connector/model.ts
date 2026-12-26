// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// What the titlebar item, its popup and the log window show, as plain functions.
// spec: docs/spec/application/shared-ui.md#connector

import { DEFAULT_CONNECTOR_CONFIG, type CommandSummary, type ConnectorConfig, type ConnectorDial, type ConnectorState, type Operation } from "@lib/connector/types";
import { LOG_CAPACITY } from "@lib/connector/log";
import type { Status } from "@src/ui/status";

export const NO_CONNECTOR: ConnectorState = {
  config: DEFAULT_CONNECTOR_CONFIG, activity: "disabled", code: false, lastTrafficAt: null, urls: [], error: null, peers: [], dials: [], apps: [],
};

export interface PlugGlyph {
  plug: "hollow" | "solid";
  /** `count`: that many peers. `dot`: Agent traffic only. `fault`: the last settings did not take. */
  mark: "none" | "count" | "dot" | "fault";
  /** More than this Mac can reach it. */
  lan: boolean;
  /** More than commands can be run. */
  code: boolean;
  title: string;
}

export const LAN_TITLE = "Any device on the network can connect and run commands";
export const CODE_TITLE = "JavaScript, patches and hooks · bearer token · off at every launch";
/** Code belongs to the address it was switched on for. */
export const CODE_ENDS = "A new address or port turns it off";
/** What a running listener lets in beyond commands from this Mac. */
export function exposure({ urls, config, code }: Pick<ConnectorState, "urls" | "config" | "code">): { lan: boolean; code: boolean } {
  return { lan: urls.length > 0 && config.scope === "lan", code: code && urls.length > 0 };
}

export function plugGlyph(state: ConnectorState): PlugGlyph {
  const { lan, code } = exposure(state);
  const { title, ...shape } = plugShape(state);
  return { ...shape, lan, code, title: [title, ...lan ? [`LAN on · ${LAN_TITLE}`] : [], ...code ? [`Code on · ${CODE_TITLE}`] : []].join("\n") };
}

function plugShape({ activity, error, peers, urls }: ConnectorState): Omit<PlugGlyph, "lan" | "code"> {
  if (error) return { plug: activity === "disabled" ? "hollow" : "solid", mark: "fault", title: `Connector · ${error}` };
  if (activity === "disabled") return { plug: "hollow", mark: "none", title: "Connector · off" };
  const best = bestHost(urls.map(url => new URL(url).hostname));
  const address = urls.find(url => new URL(url).hostname === best) ?? "";
  if (activity === "idle") return { plug: "solid", mark: "none", title: `Connector · idle · ${address}` };
  const who = peers.length ? peers.map(peer => peer.name).join(", ") : "agent";
  return { plug: "solid", mark: peers.length ? "count" : "dot", title: `Connector · ${who} · ${address}` };
}

/** Where the listener can be reached from: the connector's one switch. */
export type Reach = "off" | ConnectorConfig["scope"];
export const reachOf = ({ enabled, scope }: ConnectorConfig): Reach => enabled ? scope : "off";
export const reachPatch = (reach: Reach): Partial<ConnectorConfig> => reach === "off" ? { enabled: false } : { enabled: true, scope: reach };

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

const REACH = [/^127\./, /^169\.254\./];
/** The first address other devices can use; a loopback one only while there is no other. */
export const bestHost = (hosts: readonly string[]): string | undefined =>
  hosts.find(host => !REACH.some(near => near.test(host))) ?? hosts.find(host => !REACH[0]!.test(host)) ?? hosts[0];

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
  /** `label` ends in `…` where the command needs arguments. */
  commands: { id: string; label: string; title: string; available: boolean; runnable: boolean; moves: boolean }[];
}

export function commandGroups({ apps, peers }: ConnectorState): CommandGroup[] {
  const group = (peer: boolean) => ({ name: owner, commands }: { name: string; commands: CommandSummary[] }): CommandGroup => ({
    owner, peer,
    commands: commands.map(({ name, description, unavailable, runnable, moves = false }) => ({
      id: `${owner}.${name}`, label: runnable ? name : `${name}…`, available: unavailable === null, runnable, moves,
      title: unavailable ?? [description, moves && "Moves hardware", !runnable && "Needs arguments"].filter(Boolean).join(" · "),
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
