# Stream graph topology — behavior spec

Behavioral contracts for the orchestrator's node-graph reporting and metering.
Source pointers are per section; the code carries only load-bearing invariants inline.

## Topology fold {#graph-topology}

Source: `app/orchestrator/graph-topology.ts`

The profiler's graph is [`Graph.report()`](./stream-graph.md#description), served in
`system.perfSnapshot` on its 1 Hz poll. The fold adds only what the engine cannot know:

- the meter of a service that runs in JS, by node id from the workloads map;
- bytes per second, from the byte counters of successive reports of one epoch;
- one `<pipeId>/consumers` sink for the readers no hold names, which are views in other
  processes;
- `roles`, from the labels of `camera/<serial>` nodes.

An input from a pipe is latest-wins unless it says `lossy: false`. A latest-wins edge
shows its drop rate, a lossless one its queue's high-water mark.

## Workload metering {#metering}

Source: `app/orchestrator/metering.ts`

A common perf-reporting abstraction any loop-like unit in the orchestrator registers once,
so the native tracker/pipe thread probes and the recorder worker all become instances of
the same schema instead of hand-grown counters. Vue-free — built on the `rolling.ts`
lineage (RollingStats / allFrameStats window bookkeeping), never `perf.ts` (Vue-tainted,
renderer-only).

Hard rule (kept at the code): meters observe, never gate. Every `WorkloadHandle` method is
a safe no-op once `dispose()`d (and `measure()` still always invokes the wrapped function)
— a wiring bug or a caller reusing a handle after teardown must never throw into, or change
the outcome of, the metered path.
