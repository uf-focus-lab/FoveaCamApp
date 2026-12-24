// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// spec: docs/spec/orchestration/orchestrator-runtime.md#stream-faults

import type { Role } from "@lib/camera-config";
import type { NodeReport } from "@lib/orchestrator/graph-contract";
import { streamFaultLines, type StreamFaults } from "@lib/orchestrator/stream-faults";
import { report } from "./diagnostics.js";
import { nodeReports } from "./native-probes.js";
import type { LeaseSet } from "./session-resources.js";

const POLL_MS = 1000;
const ROLES = ["L", "C", "R"] as const satisfies readonly Role[];

/** The device's own line of a nested stream error. */
const deviceError = (error: string) => error.split("crashed: ").at(-1)!.split("\n")[0].trim();

/** The error of each camera with a failed node reading directly from it. */
export function streamFaults(serials: Record<Role, string>, reports: readonly NodeReport[]): StreamFaults {
  const faults: StreamFaults = {};
  for (const role of ROLES) {
    const failed = reports.find(r => r.state === "failed" && r.inputs.some(i => i.from === `camera/${serials[role]}`));
    if (failed) faults[role] = deviceError(failed.error ?? "stream failed");
  }
  return faults;
}

/** Reports each leased camera whose stream fails, once, and publishes the set.
 *  Returns a reader of the current set. */
export function watchStreamFaults(
  scope: string,
  leases: LeaseSet,
  disposers: { add(disposer: () => void): void },
  publish: (faults: StreamFaults) => void,
): () => StreamFaults {
  const serials = { L: leases.L.camera.serial, C: leases.C.camera.serial, R: leases.R.camera.serial };
  let known: StreamFaults = {};
  const poll = () => {
    const now = streamFaults(serials, nodeReports());
    const fresh = ROLES.filter(role => now[role] && !known[role]);
    if (ROLES.some(role => now[role] !== known[role])) publish(now);
    known = now;
    for (const role of fresh) report(scope, streamFaultLines({ [role]: now[role] })[0].title);
    return now;
  };
  const timer = setInterval(poll, POLL_MS);
  disposers.add(() => {
    clearInterval(timer);
    publish({});
  });
  return poll;
}
