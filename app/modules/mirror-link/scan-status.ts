// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { StreamFaults } from "@lib/orchestrator/stream-faults";
import type { ScanTelemetry } from "./contract";
import { SCAN_HZ_DIGITS } from "./scan";

type Eyes = Record<"L" | "R", ScanTelemetry | null>;
type Label = (scan: ScanTelemetry) => string;

const ms = (us: number) => (us / 1000).toFixed(1);
const windowText = (w: ScanTelemetry["windows"][number]) => `${ms(w.t_offset_us)}…${ms(w.t_offset_us + w.pulse_us)}`;
const flying = (eyes: Eyes) => (["L", "R"] as const).flatMap(side => eyes[side] ? [{ side, scan: eyes[side] }] : []);

/** The running scan as cells of pattern, rate, exposure window and valid share:
 *  one row while both eyes read the same, else a row per eye led by its letter. */
export function scanRows(eyes: Eyes, label: Label): string[][] {
  const rows = flying(eyes).map(({ side, scan }) => [side, label(scan), `${scan.hz.toFixed(SCAN_HZ_DIGITS)} Hz`,
    scan.windows.length > 1 ? `${scan.windows.length} windows` : `${scan.windows.map(windowText).join("")} ms`,
    `${Math.round(scan.valid_fraction * 100)}%`]);
  const shared = rows.map(([, ...cells]) => cells);
  return shared.every(cells => cells.join() === shared[0].join()) ? shared.slice(0, 1) : rows;
}

/** Each eye's period, windows and valid share in full, for the hover. */
export const flightTitle = (eyes: Eyes, label: Label) => flying(eyes).map(({ side, scan }) =>
  `${side} ${label(scan)} ${scan.hz.toFixed(SCAN_HZ_DIGITS)} Hz, ${ms(scan.period_us)} ms, ` +
  `exposed ${scan.windows.map(windowText).join(" + ")} ms, ${(scan.valid_fraction * 100).toFixed(1)}% valid`).join("; ");

/** The letters of the cameras whose streams failed. */
export const failedCameras = (faults: StreamFaults) => (["L", "C", "R"] as const).filter(role => faults[role]).join(" ");
