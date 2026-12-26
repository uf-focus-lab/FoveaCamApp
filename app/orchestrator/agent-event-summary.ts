import { checkerCells, type CheckerEyes } from "../lib/checker-transport.js";
import type { RingReadout } from "../lib/ring-code.js";

/** Only the bounded observational event log is summarized. Trusted hooks and
 * explicit snapshots continue to receive the complete authoritative readout. */
export function summarizeAgentEvent(value: unknown): unknown {
  return summarizeChecker(summarizeRing(value));
}

function summarizeChecker(value: unknown): unknown {
  const envelope = value as { session?: string; event?: { kind?: string; patch?: { checker?: CheckerEyes } } } | null;
  const event = envelope?.event;
  if (envelope?.session !== "mirror-link" || event?.kind !== "telemetry" || !event.patch?.checker) return value;
  const eyes = Object.fromEntries(Object.entries(event.patch.checker).map(([side, readout]) =>
    [side, readout && { ok: readout.ok, reason: readout.reason, source: readout.source, pitch: readout.pitch, cells: checkerCells(readout) }]));
  return { ...envelope, event: { ...event, patch: { ...event.patch, checker: eyes } } };
}

function summarizeRing(value: unknown): unknown {
  const envelope = value as { session?: string; event?: { kind?: string; patch?: Record<string, unknown> } } | null;
  const event = envelope?.event;
  if (envelope?.session !== "mirror-link" || event?.kind !== "telemetry" || !event.patch?.ring) return value;
  const ring = event.patch.ring as Record<string, RingReadout | null>;
  let changed = false;
  const summary = Object.fromEntries(Object.entries(ring).map(([side, readout]) => {
    const grid = readout?.grid;
    if (!grid) return [side, readout];
    const points = [...grid.rows, ...(grid.traceRows ?? [])].reduce((sum, row) => sum + (row.path?.length ?? 0) + (row.sampling?.before?.length ?? 0) + (row.sampling?.after?.length ?? 0), 0)
      + (grid.geometry?.sampling?.path.length ?? 0) + (grid.geometry?.sampling?.lower.length ?? 0) + (grid.geometry?.sampling?.upper.length ?? 0);
    const cells = grid.rows.reduce((sum, row) => sum + row.confidences.length, 0);
    if (points < 512 && cells < 4096) return [side, readout];
    changed = true;
    return [side, { ...readout, grid: {
      status: grid.status, reason: grid.reason, quality: grid.quality, aligned: grid.aligned,
      rows: grid.rows.length, columns: Math.max(0, ...grid.rows.map(row => row.confidences.length)),
      traceRows: grid.traceRows?.length ?? 0, points, cells,
      geometry: grid.geometry ? { kind: grid.geometry.kind, width: grid.geometry.width, height: grid.geometry.height, domain: grid.geometry.domain } : undefined,
      omitted: "bulk-grid-geometry", snapshot: "Request the session snapshot for complete decoder geometry",
    } }];
  }));
  return changed ? { ...envelope, event: { ...event, patch: { ...event.patch, ring: summary } } } : value;
}
