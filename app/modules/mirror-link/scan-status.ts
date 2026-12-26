// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { streamFaultLines, type StreamFaults } from "@lib/orchestrator/stream-faults";
import type { ScanTelemetry } from "./contract";
import { VALID_TARGET, windowShort } from "@lib/scan-limit";
import { SCAN_HZ_DIGITS } from "./scan";

type Eyes = Record<"L" | "R", ScanTelemetry | null>;
type Label = (scan: ScanTelemetry) => string;

const ms = (us: number) => (us / 1000).toFixed(1);
const windowText = (w: ScanTelemetry["windows"][number]) => `${ms(w.t_offset_us)}…${ms(w.t_offset_us + w.pulse_us)}`;
const flying = (eyes: Eyes) => (["L", "R"] as const).flatMap(side => eyes[side] ? [{ side, scan: eyes[side] }] : []);

/** The running scan as cells of pattern, rate, exposure window and valid share:
 *  one row while both eyes read the same, else a row per eye led by its letter.
 *  An eye whose camera failed has no row. */
export function scanRows(eyes: Eyes, label: Label, faults: StreamFaults = {}): string[][] {
  const rows = flying(eyes).filter(({ side }) => !faults[side]).map(({ side, scan }) => [side, label(scan), `${scan.hz.toFixed(SCAN_HZ_DIGITS)} Hz`,
    scan.windows.length > 1 ? `${scan.windows.length} windows` : `${scan.windows.map(windowText).join("")} ms`,
    validText(scan.valid_fraction)]);
  const shared = rows.map(([, ...cells]) => cells);
  return !faults.L && !faults.R && shared.every(cells => cells.join() === shared[0].join()) ? shared.slice(0, 1) : rows;
}

/** Whole percent: the status and the drawer read the same. */
export const validText = (fraction: number) => `${Math.round(fraction * 100)}%`;

/** ` · limited by …` and the path error that goes with it, or nothing. */
export const limitText = ({ limited_by, residual }: ScanTelemetry) => !limited_by ? ""
  : ` · limited by ${limited_by}${residual.errorRad === null ? "" : `, residual ${(residual.errorRad * 1000).toFixed(2)} mrad`}`;

const shortWindowText = (scan: ScanTelemetry) =>
  `window ${scan.windows.map(windowText).join(" + ")} ms, ${validText(scan.valid_fraction)} of the period · target ${VALID_TARGET}% at 1°${limitText(scan)}`;
/** Why this eye's window is too short, or null. */
export const shortWindow = (scan: ScanTelemetry): string | null =>
  windowShort(scan.valid_fraction) ? `Exposure ${shortWindowText(scan)}` : null;

/** Per row of `scanRows`: why its window is too short, or null. */
export function shortWindows(eyes: Eyes, label: Label, faults: StreamFaults = {}): (string | null)[] {
  const seen = flying(eyes).filter(({ side }) => !faults[side]);
  return seen.slice(0, scanRows(eyes, label, faults).length).map(({ side, scan }) => windowShort(scan.valid_fraction)
    ? `${side} exposure ${shortWindowText(scan)}` : null);
}

/** Each eye's period, windows and valid share in full, for the hover. */
export const flightTitle = (eyes: Eyes, label: Label) => flying(eyes).map(({ side, scan }) =>
  `${side} ${label(scan)} ${scan.hz.toFixed(SCAN_HZ_DIGITS)} Hz, ${ms(scan.period_us)} ms, ` +
  `exposed ${scan.windows.map(windowText).join(" + ")} ms, ${(scan.valid_fraction * 100).toFixed(1)}% valid${limitText(scan)}`).join("; ");

/** The cameras whose streams failed, each with its device error. */
export const failedCameras = (faults: StreamFaults) => (["L", "C", "R"] as const).flatMap(role =>
  faults[role] ? [{ role, title: streamFaultLines({ [role]: faults[role] })[0].title }] : []);
