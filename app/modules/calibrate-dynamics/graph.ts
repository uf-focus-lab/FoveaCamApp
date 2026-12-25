// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Mirror dynamics' stream graph: the raw pipe of every camera the rig reads now.
// spec: docs/spec/application/mirror-dynamics.md

import type { Eye } from "@lib/eyes";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { Description, OwnedGraph } from "@orchestrator/graph";
import { rawNodes, tripleNodes } from "@orchestrator/graph-nodes";
import type { RawPipeAdvertSpec } from "@orchestrator/raw-pipe";

const APP = "calibrate-dynamics";
/** Frames a ring holds: a burst of visits, or the wide camera's LED search. */
const RING_DEPTH: Record<Eye | "C", number> = { L: 12, C: 10, R: 12 };

type Leases = CalibratedTriple["leases"];

/** An open raw ring and what its frames look like. */
export interface RawRing {
  serial: string;
  pixelFormat: Leases["C"]["camera"]["pixel_format"];
  shmName: string;
  spec: RawPipeAdvertSpec;
}

/** Holds the raw pipes of `read` and returns their rings. Declared again after a
 *  camera's format changed, so each spec is the one its frames have. */
export function readRaw(graph: OwnedGraph, leases: Leases, read: Iterable<Eye | "C">): Partial<Record<Eye | "C", RawRing>> {
  const roles = [...read], specs = {} as Record<Eye | "C", RawPipeAdvertSpec>;
  const { nodes, labels } = tripleNodes({ leases });
  for (const role of roles) {
    const raw = rawNodes({ [role]: leases[role].camera }, "raw", RING_DEPTH[role]);
    Object.assign(nodes, raw.nodes);
    specs[role] = raw.pipes[role]!;
  }
  const description: Description = {
    nodes, labels,
    services: { [APP]: { kind: "analysis", transport: "native" } },
    holds: roles.map((role) => ({ pipe: specs[role].id, maxHz: Infinity, by: APP, port: role })),
  };
  const applied = graph.apply(description);
  return Object.fromEntries(roles.map((role) => {
    const { serial, pixel_format: pixelFormat } = leases[role].camera;
    return [role, { serial, pixelFormat, shmName: applied[specs[role].id]!.shmName!, spec: specs[role] }];
  }));
}
