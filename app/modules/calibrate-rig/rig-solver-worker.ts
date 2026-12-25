// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { parentPort } from "node:worker_threads";
import { connectorError } from "@lib/connector/types";
import { createSolverWork, type SolverIn, type SolverOut } from "./rig-solver-work";

let work: ReturnType<typeof createSolverWork> | null = null;

parentPort!.on("message", (message: SolverIn) => {
  const { id } = message;
  try {
    let value: unknown = null;
    if (message.kind === "open") work = createSolverWork(message.terms);
    else value = message.kind === "add" ? work!.add(message.pose) : work!.solve();
    parentPort!.postMessage({ id, value } satisfies SolverOut);
  } catch (error) {
    const { code, message: text } = connectorError(error);
    parentPort!.postMessage({ id, error: { code, message: text } } satisfies SolverOut);
  }
});
