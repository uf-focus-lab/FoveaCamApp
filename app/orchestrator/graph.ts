// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The process's stream graph as data: sessions apply descriptions of what they
// need, the native engine makes the running graph equal them. Until `setGraph`
// gives it the engine (vitest), an in-memory graph with the same rules stands in.
// spec: docs/spec/orchestration/stream-graph.md#description

import type { Applied, Description, Node, Output, Row, Service } from "core/Graph";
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

let engine: GraphApi = memoryGraph();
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
  let open = true;
  scope.defer(() => {
    open = false;
    applyGraph(owner, {});
  });
  const apply = (description: Description) => {
    if (!open) throw new Error(`graph: ${owner} has gone`);
    const applied = applyGraph(owner, description);
    current = description;
    rings = applied;
    return applied;
  };
  return {
    apply,
    setParams(id, params) {
      const node = current.nodes?.[id];
      if (!node) return;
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

const fail = (id: string, why: string): never => {
  throw new Error(`graph: ${id} ${why}`);
};
const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const [x, y] = [a, b].map((o) => Object.entries(o).filter(([, value]) => value !== undefined));
  return x!.length === y!.length && x!.every(([key, value]) => same(value, (b as Record<string, unknown>)[key]));
};
/** The inputs a kind cannot do without; one beyond comes and goes while the node runs. */
const NEEDS: Partial<Record<Node["kind"], number>> = { vergence: 2, fovea: 1 };
const needed = (node: Node) => (node.inputs ?? []).slice(0, NEEDS[node.kind]);
const shape = (node: Node) => { const { params: _, ...rest } = node; return { ...rest, inputs: needed(node) }; };

/** The kinds that keep running when their source is replaced. */
const FOLLOWS = new Set<Node["kind"]>(["kcf", "hybrid", "servo", "template-match", "vergence", "marker-servo", "marker-aim", "mirror-out"]);

const FIELDS = new Set<string>(["nodes", "holds", "services", "labels"] satisfies (keyof Description)[]);

/** The engine's ownership, reconcile and checking rules, without producers. */
export function memoryGraph(): GraphApi & { emit(id: string, result: unknown): void } {
  const declared = new Map<string, Description>();
  let live = new Map<string, { node: Node; epoch: number }>();
  const taps = new Map<string, Set<(result: unknown) => void>>();
  let epoch = 0;

  function merged(): Map<string, Node> {
    const nodes = new Map<string, Node>();
    const add = (id: string, node: Node): void => {
      const other = nodes.get(id);
      if (other && !same(other, node)) fail(id, "is declared differently by two owners");
      nodes.set(id, node);
    };
    for (const { nodes: named } of declared.values())
      for (const [id, node] of Object.entries(named ?? {})) add(id, node);
    const open = [...declared.values()].flatMap((d) => (d.holds ?? []).map((hold) => hold.pipe));
    const path = new Set<string>(), done = new Set<string>();
    const visit = (id: string): void => {
      if (path.has(id)) fail(id, "is part of a cycle");
      if (done.has(id)) return;
      const node = nodes.get(id) ?? live.get(id)?.node ?? fail(id, "is read but is no node");
      nodes.set(id, node);
      path.add(id);
      for (const input of node.inputs ?? []) visit(input);
      path.delete(id);
      done.add(id);
      order.push(id);
    };
    const order: string[] = [];
    for (const id of [...nodes.keys(), ...open]) visit(id);
    for (const { holds } of declared.values())
      for (const { pipe, maxHz = 0 } of holds ?? []) {
        const node = nodes.get(pipe) as { output?: object; expose?: object };
        if (!node.output) fail(pipe, "has no output to hold");
        if (maxHz > 0 && !node.expose) fail(pipe, "is held at a ring rate without `expose`");
      }
    return new Map(order.map((id) => [id, nodes.get(id)!]));
  }

  return {
    apply(owner, description) {
      const unknown = Object.keys(description).find((field) => !FIELDS.has(field));
      if (unknown) throw new Error(`graph: a description has no field \`${unknown}\``);
      const before = declared.get(owner);
      declared.set(owner, description);
      let nodes: Map<string, Node>;
      try {
        nodes = merged();
      } catch (error) {
        if (before) declared.set(owner, before);
        else declared.delete(owner);
        throw error;
      }
      const next: typeof live = new Map();
      for (const [id, node] of nodes) {
        const old = live.get(id);
        const kept = old && same(shape(old.node), shape(node))
          && (FOLLOWS.has(node.kind) || needed(node).every((input) => next.get(input)!.epoch === live.get(input)?.epoch));
        next.set(id, { node, epoch: kept ? old.epoch : ++epoch });
      }
      const replaced = [...next].filter(([id, { epoch }]) => live.has(id) && live.get(id)!.epoch !== epoch).map(([id]) => id);
      live = next;
      const mine = [...replaced, ...Object.keys(description.nodes ?? {}), ...(description.holds ?? []).map((hold) => hold.pipe)];
      return Object.fromEntries(mine.map((id) => {
        const { node, epoch } = live.get(id)!;
        return [id, { epoch, ...("expose" in node && node.expose ? { shmName: `${id}#${epoch}` } : {}) }];
      }));
    },
    patch(owner, id, params) {
      const node = declared.get(owner)?.nodes?.[id];
      if (!node) throw new Error(`graph: ${id} is not declared by ${owner}`);
      if ([...declared].some(([other, { nodes }]) => other !== owner && nodes?.[id])) return false;
      const next = { ...node, params } as Node;
      declared.set(owner, { ...declared.get(owner), nodes: { ...declared.get(owner)!.nodes, [id]: next } });
      live.set(id, { ...live.get(id)!, node: next });
      return true;
    },
    tap(id, read) {
      if (!live.has(id)) fail(id, "is no node");
      const all = taps.get(id) ?? taps.set(id, new Set()).get(id)!;
      all.add(read);
      return () => void all.delete(read);
    },
    /** What the node `id` would show its taps. */
    emit(id, result) {
      for (const read of [...(taps.get(id) ?? [])]) read(result);
    },
    report() {
      const rows = new Map<string, Row>();
      const frame = (node: Node | undefined) => node && "output" in node
        ? { kind: "frame" as const, pixelFormat: node.output.pixelFormat, dtype: node.output.dtype } : null;
      const read = (from: string, port: string, transport: Row["inputs"][number]["transport"] = "native") =>
        ({ from, port, transport, type: frame(live.get(from)?.node) ?? { kind: "frame" as const, pixelFormat: "RGBA8", dtype: "U8" } });
      for (const [id, { node, epoch }] of live)
        rows.set(id, {
          id, kind: node.kind, transport: "output" in node ? "pipe" : "native", owners: [], epoch, state: "parked",
          inputs: (node.inputs ?? []).map((from, i) => read(from, String(i))), output: frame(node),
          ...("output" in node ? { pipe: { consumers: 0, bytesTotal: 0, readers: [] } } : {}),
        });
      for (const [owner, { nodes, services }] of declared) {
        for (const id of Object.keys(nodes ?? {})) rows.get(id)!.owners.push(owner);
        for (const [id, service] of Object.entries<Service>(services ?? {})) {
          const row = rows.get(id) ?? { id, kind: "", transport: "native" as const, owners: [], inputs: [], output: null };
          if (!row.kind) Object.assign(row, { kind: service.kind ?? "", transport: service.transport ?? "native", output: service.output ?? null });
          row.owners.push(owner);
          row.inputs.push(...(service.inputs ?? []).map((input) => ({ ...input, transport: "native" as const })));
          rows.set(id, row);
        }
      }
      for (const { holds, labels } of declared.values()) {
        for (const { pipe, maxHz = 0, by = "", port = "in" } of holds ?? []) {
          const held = rows.get(pipe)!;
          held.state = "running";
          held.pipe!.consumers++;
          held.pipe!.readers.push({ by, maxHz });
          rows.get(by)?.inputs.push(read(pipe, port, maxHz > 0 ? "ring" : "native"));
        }
        for (const [id, label] of Object.entries(labels ?? {})) {
          const row = rows.get(id);
          if (row) row.label = label;
        }
      }
      const runsJs = (id: string) => ["js", "worker"].includes(rows.get(id)?.transport ?? "");
      return [...rows.values()].map((row) => ({
        ...row,
        inputs: row.inputs.map((input) =>
          input.transport === "native" && (runsJs(row.id) || runsJs(input.from)) ? { ...input, transport: "js" as const } : input),
      }));
    },
  };
}
