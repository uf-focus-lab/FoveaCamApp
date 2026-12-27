// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The process's stream graph as data: sessions apply descriptions of what they
// need, the native engine makes the running graph equal them.
// spec: docs/spec/orchestration/stream-graph.md#description

import type { Applied, Description, Node, Output, Row } from "core/Graph";
import { span } from "./diagnostics.js";
import type { ResourceScope } from "./resource-session.js";
import type { PipeInput } from "./vision-worker-protocol.js";

export type { Applied, Description, Hold, Input, Node, Output, Row, Service } from "core/Graph";

export interface GraphApi {
  apply(owner: string, description: Description): Record<string, Applied>;
  patch(owner: string, id: string, params: object): boolean;
  tap(id: string, read: (result: unknown) => void): () => void;
  report(): Row[];
}

/** What a result may reach JavaScript for; none of them is on the way to a mirror. */
export type TapUse = "display" | "telemetry" | "solver" | "control";

/** Until `setGraph`: the graph the tests' setup file stands in. */
let engine = (globalThis as { graphForTests?: () => GraphApi }).graphForTests?.() as GraphApi;
let changed = (): void => {};
const owners = new Map<string, Description>();
/** Workers told of a replaced ring, for as long as their owner holds it for them. */
const readers = new Set<{ owner: string; by: string; pipe: string; epoch: number; moved: (ring: Applied) => void }>();
const isHeld = ({ owner, by, pipe }: { owner: string; by: string; pipe: string }): boolean =>
  !!owners.get(owner)?.holds?.some((hold) => hold.by === by && hold.pipe === pipe);

/** Installs the engine; `onChange` runs after every applied description. */
export function setGraph(next: GraphApi, onChange: () => void = () => {}): void {
  engine = next;
  changed = onChange;
  owners.clear();
  readers.clear();
}

/** Makes the part of the graph `owner` declared equal `description`; `{}` is
 *  teardown. A rejected description changes nothing. */
export function applyGraph(owner: string, description: Description): Record<string, Applied> {
  const applied = engine.apply(owner, description);
  if (Object.values(description).some((part) => Object.keys(part ?? {}).length)) owners.set(owner, description);
  else owners.delete(owner);
  changed();
  for (const reader of [...readers]) {
    if (!isHeld(reader)) {
      readers.delete(reader);
      continue;
    }
    const now = applied[reader.pipe];
    if (!now || now.epoch === reader.epoch) continue;
    reader.epoch = now.epoch;
    reader.moved(now);
  }
  return applied;
}

/** The declared output of a pipe some owner named. */
export function declaredOutput(id: string): Output {
  for (const { nodes } of owners.values()) {
    const node = nodes?.[id];
    if (node && "output" in node) return node.output;
  }
  throw new Error(`graph: ${id} is no declared pipe`);
}

export const graphReport = (): Row[] => engine.report();

/** Drops every node and hold an owner left behind; what is only drawn stays. */
export function releaseNodes(): void {
  for (const [owner, { nodes, holds, ...drawn }] of [...owners])
    if (nodes || holds) applyGraph(owner, drawn);
}

export interface OwnedGraph {
  apply(description: Description): Record<string, Applied>;
  /** New params for one declared node, live where its kind can take them. */
  setParams<K extends Node["kind"]>(id: string, params: Extract<Node, { kind: K }>["params"]): void;
  /** Runs `read` with the newest results of a declared node until released.
   *  @remarks every caller is on the list of `control-path.ts`. */
  tap<T>(id: string, use: TapUse, read: (result: T) => void): () => void;
  /** What the worker `by` opens: the ring of each pipe held for it, by port.
   *  `moved` runs with an input whose node was replaced. */
  inputsOf(by: string, moved?: (input: PipeInput) => void): PipeInput[];
}

const inputOf = (role: string, pipe: string, { shmName }: Applied): PipeInput => {
  const { width, height, channels, bytesPerFrame, maxBytes } = declaredOutput(pipe);
  return { role, shmName: shmName!, width, height, channels, bytesPerFrame: maxBytes ?? bytesPerFrame };
};

/** The part of the graph one activation declares. It goes when `scope` drains. */
export function ownGraph(scope: Pick<ResourceScope, "defer">, owner: string): OwnedGraph {
  let current: Description = {};
  let rings: Record<string, Applied> = {};
  let open = true, started = false;
  scope.defer(() => {
    open = false;
    applyGraph(owner, {});
  });
  const apply = (description: Description) => {
    if (!open) throw new Error(`graph: ${owner} has gone`);
    const from = performance.now();
    const applied = applyGraph(owner, description);
    if (!started) span("graph.start", performance.now() - from, { owner });
    started = true;
    current = description;
    rings = applied;
    return applied;
  };
  return {
    apply,
    setParams(id, params) {
      const node = current.nodes?.[id];
      if (!node) throw new Error(`graph: ${owner} declares no node ${id}`);
      const next = { ...current, nodes: { ...current.nodes, [id]: { ...node, params } as Node } };
      if (engine.patch(owner, id, params ?? {})) current = next;
      else apply(next);
    },
    tap: (id, _use, read) => engine.tap(id, read as (result: unknown) => void),
    inputsOf(by, moved) {
      if (moved) for (const reader of readers) if (reader.owner === owner && reader.by === by) readers.delete(reader);
      return (current.holds ?? []).filter((hold) => hold.by === by && hold.maxHz).map(({ pipe, port = "in" }) => {
        if (moved) readers.add({ owner, by, pipe, epoch: rings[pipe]!.epoch, moved: (ring) => moved(inputOf(port, pipe, ring)) });
        return inputOf(port, pipe, rings[pipe]!);
      });
    },
  };
}

/** Draws services and labels beside the graph; returns their removal. */
export function drawGraph(owner: string, drawn: Pick<Description, "services" | "labels">): () => void {
  applyGraph(owner, drawn);
  return () => void applyGraph(owner, {});
}
