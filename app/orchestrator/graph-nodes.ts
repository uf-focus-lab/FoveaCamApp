// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Node declarations of `Graph.apply`, from the pipe specs the wrappers share.
// spec: docs/spec/orchestration/stream-graph.md#description

import type { Expose, Output } from "core/Graph";
import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";

/** A node's `output` and `expose` for a pipe other processes read. */
export function outputOf({ id: _, ringDepth, ...spec }: PipeSpec & { significantBits?: number }): { output: Output; expose: Expose } {
  const { significantBits: _bits, ...output } = spec;
  return { output, expose: { ringDepth } };
}
