// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The orchestrator's end of the solver thread.

import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ConnectorError } from "@lib/connector/types";
import type { RigSolver } from "./capture-sequence";
import type { RigTerms, SolverIn, SolverOut } from "./rig-solver-work";

/** The bundled worker, next to the orchestrator bundle. */
const workerPath = () => join(dirname(fileURLToPath(import.meta.url)), "calibrate-rig-solver-worker.js");

export function createRigSolver(terms: RigTerms, file = workerPath()): RigSolver {
  const thread = new Worker(file), waiting = new Map<number, { resolve(value: never): void; reject(error: Error): void }>();
  let last = 0, ended: ConnectorError | null = null;
  const end = (error: ConnectorError) => {
    ended ??= error;
    for (const { reject } of waiting.values()) reject(ended);
    waiting.clear();
  };
  const ask = <T>(message: SolverIn extends infer M ? (M extends { id: number } ? Omit<M, "id"> : never) : never) => new Promise<T>((resolve, reject) => {
    if (ended) return reject(ended);
    waiting.set(++last, { resolve, reject });
    thread.postMessage({ ...message, id: last });
  });
  thread.on("message", (out: SolverOut) => {
    const asked = waiting.get(out.id);
    waiting.delete(out.id);
    if ("error" in out) asked?.reject(new ConnectorError(out.error.code, out.error.message));
    else asked?.resolve(out.value as never);
  });
  thread.on("error", error => end(new ConnectorError("solver_failed", error.message)));
  thread.on("exit", () => end(new ConnectorError("solver_failed", "The solver ended.")));
  ask({ kind: "open", terms }).catch(() => {});
  return {
    add: pose => ask({ kind: "add", pose }),
    solve: () => ask({ kind: "solve" }),
    close() {
      end(new ConnectorError("stopped", "The solve was stopped."));
      void thread.terminate();
    },
  };
}
