// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// `Graph.report()` as the topology the profiler draws: adds the meters of services
// that run in JS, byte rates from the pipe counters, and a sink per pipe other
// processes read. spec: docs/spec/orchestration/graph.md#graph-topology

import type { Row } from "core/Graph";
import type { GraphEdge, GraphNode, GraphTopology, NodeStats, StreamType } from "@lib/orchestrator/graph-contract.js";
import type { WorkloadSnapshot, WorkloadStreamStat } from "@lib/orchestrator/stats.js";
import { drawGraph } from "./graph.js";

// Same threshold as the profiler's SATURATED styling (utilizationLevel "high").
const SATURATED_UTILIZATION = 0.9;

const peak = (streams: Record<string, WorkloadStreamStat> | undefined, key: "ratePerSec" | "maxIntervalMs"): number | undefined => {
  const values = Object.values(streams ?? {}).flatMap((s) => s[key] ?? []);
  return values.length ? Math.max(...values) : undefined;
};

const statsOf = (w: WorkloadSnapshot): NodeStats => ({
  utilization: w.utilization,
  ratePerSec: peak(w.outputs, "ratePerSec") ?? 0,
  maxIntervalMs: peak(w.outputs, "maxIntervalMs") ?? 0,
  dropsPerSec: w.drops.ratePerSec,
  dropsTotal: w.drops.total,
  saturated: w.utilization >= SATURATED_UTILIZATION,
});

/** The last segment of a path-like id, for a node nobody gave a kind. */
export function kindOfId(id: string): string {
  const [last = "", family = last] = id.split("/").reverse();
  return family === "fovea" || /^\d+$/.test(last) ? family : last.split("@")[0]!;
}

const defined = <T extends object>(o: T): T | undefined => {
  const entries = Object.entries(o).filter(([, value]) => value !== undefined);
  return entries.length ? (Object.fromEntries(entries) as T) : undefined;
};

/** Folds successive reports; keeps the byte counters between them. */
export function topologyFold(): (rows: readonly Row[], workloads: Record<string, WorkloadSnapshot>, at?: number) => GraphTopology {
  let seq = 0;
  let counted = new Map<string, { epoch?: number; bytes: number; at: number }>();

  return (rows, workloads, at = Date.now()) => {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const before = counted;
    counted = new Map(rows.flatMap((r) => (r.pipe ? [[r.id, { epoch: r.epoch, bytes: r.pipe.bytesTotal, at }]] : [])));
    const bytesPerSec = (id: string): number | undefined => {
      const now = counted.get(id), was = before.get(id);
      return now && was && now.epoch === was.epoch && at > was.at ? ((now.bytes - was.bytes) * 1000) / (at - was.at) : undefined;
    };
    const meterOf = (id: string): WorkloadSnapshot | undefined => byId.get(id)?.stats as WorkloadSnapshot | undefined ?? workloads[id];
    const sent = (id: string) => defined({
      hz: peak(meterOf(id)?.outputs, "ratePerSec"),
      bytesPerSec: bytesPerSec(id),
      maxIntervalMs: peak(meterOf(id)?.outputs, "maxIntervalMs"),
    });

    const nodes: GraphNode[] = [], edges: GraphEdge[] = [];
    const roles: Record<string, string> = {};
    for (const row of rows) {
      const meter = meterOf(row.id);
      nodes.push({
        id: row.id,
        kind: row.kind || kindOfId(row.id),
        output: row.output as StreamType | null,
        transport: row.transport,
        ...defined({
          epoch: row.epoch,
          state: row.state,
          error: row.error,
          stats: meter && statsOf(meter),
          pipe: row.pipe && { consumers: row.pipe.consumers, bytesTotal: row.pipe.bytesTotal },
        }),
      });
      const serial = /^camera\/([^/]+)$/.exec(row.id)?.[1];
      if (serial && row.label) roles[serial] = row.label;

      for (const input of row.inputs) {
        const tx = sent(input.from);
        const port = meter?.inputs[input.port];
        const rx = defined({
          hz: port?.ratePerSec ?? peak(meter?.inputs, "ratePerSec"),
          maxIntervalMs: port?.maxIntervalMs ?? peak(meter?.inputs, "maxIntervalMs"),
        });
        const lossy = input.lossy ?? byId.get(input.from)?.transport === "pipe";
        edges.push({
          from: input.from,
          to: row.id,
          port: input.port,
          type: input.type as StreamType,
          ratePerSec: rx?.hz,
          ...defined({
            tx,
            rx,
            lossy: lossy || undefined,
            dropPerSec: !lossy ? undefined
              : tx?.hz !== undefined && rx?.hz !== undefined ? Math.max(0, tx.hz - rx.hz) : meter?.drops.ratePerSec,
            queue: lossy ? undefined : (input.queue ?? meter?.queue),
          }),
        });
      }

      // Readers the graph does not name: views in other processes.
      const consumers = row.pipe ? row.pipe.consumers - row.pipe.readers.filter((reader) => reader.by).length : 0;
      if (consumers > 0) {
        const id = `${row.id}/consumers`, tx = sent(row.id);
        nodes.push({ id, kind: "view", output: null, transport: "sink" });
        edges.push({
          from: row.id, to: id, port: "in", type: row.output as StreamType, consumers, lossy: true,
          ratePerSec: tx?.hz, bytesPerSec: tx?.bytesPerSec, ...defined({ tx }),
        });
      }
    }
    return { seq: ++seq, at, nodes, edges, ...(Object.keys(roles).length ? { roles } : {}) };
  };
}

export interface GraphWiring {
  nodes: { id: string; kind: string; output: StreamType | null; transport: GraphNode["transport"]; owner?: string }[];
  edges: { from: string; to: string; port: string; type: StreamType; lossy?: boolean }[];
  /** Serial → L, C or R. */
  roles?: Record<string, string>;
}

let wirings = 0;

/** What sessions not yet ported to `Graph.apply` draw. */
export function registerGraphWiring({ nodes, edges, roles = {} }: GraphWiring): () => void {
  const inputsOf = (id: string) => edges.filter((e) => e.to === id).map(({ to: _, ...input }) => input);
  const services = Object.fromEntries([
    ...edges.map(({ to }) => [to, { inputs: inputsOf(to) }] as const),
    ...nodes.map(({ id, kind, output, transport }) =>
      [id, { kind, output, transport: transport as Exclude<typeof transport, "channel" | "pipe">, inputs: inputsOf(id) }] as const),
  ]);
  const labels = Object.fromEntries(Object.entries(roles).map(([serial, role]) => [`camera/${serial}`, role]));
  return drawGraph(`wiring/${++wirings}`, { services, labels });
}
