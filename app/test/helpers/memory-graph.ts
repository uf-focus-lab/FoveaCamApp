// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Vitest setup: the graph that stands in for the running one. The native engine
// checks and plans every description, so what it would refuse fails here too.
// spec: docs/spec/orchestration/stream-graph.md#description

import { createRequire } from "node:module";
import type { check as Check, Description, Node, Row, Service } from "core/Graph";
import type { GraphApi } from "@orchestrator/graph";

let native: typeof Check | undefined;
/** Past `vi.mock("core")`, and loaded by the first test that declares something. */
const check: typeof Check = (...args) => (native ??= createRequire(import.meta.url)("core").Graph.check as typeof Check)(...args);

/** The native engine's own planning, without a node behind it. */
export function memoryGraph(): GraphApi & { emit(id: string, result: unknown): void } {
  const declared = new Map<string, Description>();
  let live = new Map<string, { node: Node; epoch: number }>();
  const taps = new Map<string, Set<(result: unknown) => void>>();
  let epoch = 0;

  const running = () => ({ owners: Object.fromEntries(declared), nodes: Object.fromEntries([...live].map(([id, { node }]) => [id, node])) });

  return {
    apply(owner, description) {
      const { order, replaced } = check(owner, description, running());
      if (Object.values(description).some((part) => Object.keys(part ?? {}).length)) declared.set(owner, description);
      else declared.delete(owner);
      const named = new Map([...declared.values()].flatMap(({ nodes }) => Object.entries(nodes ?? {})));
      const before = live;
      live = new Map(order.map((id) => [id, {
        node: named.get(id) ?? before.get(id)!.node,
        epoch: replaced.includes(id) ? ++epoch : before.get(id)!.epoch,
      }]));
      const mine = [...replaced, ...Object.keys(description.nodes ?? {}), ...(description.holds ?? []).map((hold) => hold.pipe)];
      return Object.fromEntries(mine.map((id) => {
        const { node, epoch } = live.get(id)!;
        return [id, { epoch, ...("expose" in node && node.expose ? { shmName: `${id}#${epoch}` } : {}) }];
      }));
    },
    patch(owner, id, params) {
      const description = declared.get(owner), node = description?.nodes?.[id];
      if (!node) throw new Error(`graph: ${id} is not declared by ${owner}`);
      if ([...declared].some(([other, { nodes }]) => other !== owner && nodes?.[id])) return false;
      const next = { ...node, params } as Node;
      const changed = { ...description, nodes: { ...description!.nodes, [id]: next } };
      if (check(owner, changed, running()).replaced.length) return false;
      declared.set(owner, changed);
      live.set(id, { ...live.get(id)!, node: next });
      return true;
    },
    tap(id, read) {
      if (!live.has(id)) throw new Error(`graph: ${id} is no node`);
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

(globalThis as { graphForTests?: () => GraphApi }).graphForTests = memoryGraph;
