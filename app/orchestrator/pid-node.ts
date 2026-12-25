// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Graph-visible PID controller node: control math a module ran inline becomes a
// first-class topology node, consuming an upstream analysis result and producing a
// downstream command at the upstream RESULT rate (never per-frame). Draws
// itself on the graph and owns the renderer-driven override slot (pin output, reset
// controllers while engaged, velocity-form reseed for jump-free release).
// spec: docs/spec/orchestration/controller.md#pid-node

import type { PID, PID2D } from "@lib/pid.js";
import { drawGraph } from "./graph.js";
import { registerWorkload } from "./metering.js";
import type { StreamType } from "@lib/orchestrator/graph-contract.js";
import type {
  PidOverrideCommand,
  PidOverrideState,
} from "@lib/orchestrator/pid-override-contract.js";

/** Any named controller a node holds — scalar or 2D; both expose `reset()`. */
export type Controller = PID | PID2D;

/** An edge INTO the node (its analysis input, e.g. the scope's projection). */
export interface PidNodeInput {
  from: string;
  port: string;
  /** Stream type of the edge (defaults to an analysis stream tagged `pid`). */
  type?: StreamType;
}

/** An edge OUT of the node (into a downstream consumer, e.g. the controller). */
export interface PidNodeOutput {
  to: string;
  port: string;
  type?: StreamType;
}

export interface PidNodeOptions<V> {
  /** Node id — build via `nodeId.win(windowId, "pid")` (never inline). */
  id: string;
  kind: "pid";
  /** Live input edges (topology only — the node reads its result via `step`). */
  inputs: PidNodeInput[];
  /** Live output edges (topology only — the caller forwards `step`'s result). */
  outputs: PidNodeOutput[];
  /** The named DOFs this node integrates (reset together while overridden). */
  controllers: Record<string, Controller>;
  /** Advertised output stream type (default analysis/"pid"). */
  output?: StreamType;
  /**
   * Release hook: reseed the controllers from the LAST override value so the
   * resumed control output is continuous. Invoked by `override.release()` with
   * the value the slot held at release. Omit only if a jump on release is
   * acceptable (required for the drag path).
   */
  seed?: (lastOverride: V) => void;
}

/**
 * What `step()` returns while the override is ENGAGED: a marker carrying the
 * override value, distinct from a plain `V` (which means the control fn ran
 * normally). Callers that only need the command use {@link outputOf}; callers
 * that must know whether control was bypassed check {@link isOverrideHeld}
 * (or read `handle.override.engaged`).
 */
export type OverrideHeld<V> = { held: true; value: V };

export function isOverrideHeld<V>(r: V | OverrideHeld<V>): r is OverrideHeld<V> {
  return (
    typeof r === "object" &&
    r !== null &&
    (r as { held?: unknown }).held === true
  );
}

/** The command output regardless of whether the override was engaged. */
export function outputOf<V>(r: V | OverrideHeld<V>): V {
  return isOverrideHeld(r) ? r.value : r;
}

/**
 * The renderer-facing override handle. `engage`/`update` are the same
 * (idempotent engage — the slot has no "already engaged" error state); the wire
 * command collapses to whichever the module maps them to. `release()` clears
 * the slot and runs the node's `seed`.
 */
export interface OverrideSlot<V> {
  readonly engaged: boolean;
  /** Current override value (null while released). */
  readonly value: V | null;
  /** Engage the override at `v` (or move it there while already engaged). */
  engage(v: V): void;
  /** Alias of {@link engage} — reads as "update the pinned value". */
  update(v: V): void;
  /** Release: clear the slot, then reseed the controllers via the node's
   *  `seed` hook so control resumes continuously. No-op when not engaged. */
  release(): void;
}

export interface PidNodeHandle<V> {
  readonly id: string;
  /** Run one control step: `fn` computes the command from the upstream result,
   *  UNLESS the override is engaged — then `fn` is skipped, every controller is
   *  reset, and the pinned override value is returned (wrapped as
   *  {@link OverrideHeld}). Use {@link outputOf} to get the command either way. */
  step(fn: () => V): V | OverrideHeld<V>;
  /** Count one arrival on a named input port (meter only — the node still
   *  reads its result via `step`). Feeds the graph edge's RX rate. */
  ingest(port: string): void;
  readonly override: OverrideSlot<V>;
  /** Retire the topology wiring entry. */
  dispose(): void;
}

/** Default stream type for a control edge — a named analysis record (there is
 *  no frame on the control path; the scope→pid→controller links carry scalars). */
const PID_STREAM: StreamType = { kind: "analysis", schema: "pid" };

/**
 * Create a graph-visible PID controller node. Generic over the override/output
 * value type `V` (the same type flows through `override.engage(v)`, the `seed`
 * hook, and `step`'s return). Registers its topology wiring immediately;
 * `dispose()` retires it.
 */
export function createPidNode<V>(opts: PidNodeOptions<V>): PidNodeHandle<V> {
  const { id, kind, controllers, seed } = opts;
  const output = opts.output ?? PID_STREAM;
  const controllerList = Object.values(controllers);

  // --- override slot ---------------------------------------------------------
  let engaged = false;
  let value: V | null = null;

  const engage = (v: V): void => {
    engaged = true;
    value = v;
  };
  const override: OverrideSlot<V> = {
    get engaged() {
      return engaged;
    },
    get value() {
      return value;
    },
    engage,
    update: engage, // idempotent engage — same transition, clearer intent
    release() {
      if (!engaged) return;
      // Capture BEFORE clearing so `seed` sees the value the slot held.
      const last = value as V;
      engaged = false;
      value = null;
      seed?.(last);
    },
  };

  const undraw = drawGraph(id, {
    services: {
      [id]: { kind, transport: "js", output, inputs: opts.inputs.map(({ from, port, type = PID_STREAM }) => ({ from, port, type })) },
      ...Object.fromEntries(opts.outputs.map((o) =>
        [o.to, { inputs: opts.outputs.filter(({ to }) => to === o.to).map(({ port, type = output }) => ({ from: id, port, type })) }])),
    },
  });

  // Self-meter keyed by the NODE id (the fold reads workloads by id): without it the pid → controller edge would have no tx
  // rate, and the controller's serial meter (empty `inputs`) would supply a
  // false 0 Hz rx — the profiler edge reading "0Hz" during live control.
  // `step` emits one unit per output port per tick (held or computed — either
  // way a command went downstream); `ingest` is the caller's per-arrival hook.
  const meter = registerWorkload(id, {
    inputs: opts.inputs.map((i) => i.port),
    outputs: opts.outputs.map((o) => o.port),
  });
  const emitAll = (): void => {
    for (const o of opts.outputs) meter.emit(o.port);
  };

  return {
    id,
    step(fn: () => V): V | OverrideHeld<V> {
      if (engaged) {
        // Hold every controller reset each tick so no windup builds behind the
        // override; the output is the pinned value, not a computed command.
        for (const c of controllerList) c.reset();
        emitAll();
        return { held: true, value: value as V };
      }
      const out = meter.measure(fn);
      emitAll();
      return out;
    },
    ingest(port: string): void {
      meter.ingest(port);
    },
    override,
    dispose() {
      meter.dispose();
      undraw();
    },
  };
}

/**
 * Server-side mapping from a {@link PidOverrideCommand} to the slot, returning
 * the fresh {@link PidOverrideState} for the module to `setState`. Keeps the
 * engage/update/release wiring identical across modules (reusable by any
 * module): a module's command handler is one line —
 * `return applyPidOverride(node.override, arg)` followed by mirroring the
 * result into contract state.
 */
export function applyPidOverride<V>(
  slot: OverrideSlot<V>,
  command: PidOverrideCommand<V>,
): PidOverrideState<V> {
  if ("release" in command && command.release) slot.release();
  else if ("value" in command) slot.engage(command.value);
  return { engaged: slot.engaged, value: slot.value };
}
