// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { streamFaultLines, type StreamFaults } from "@lib/orchestrator/stream-faults";
import type { PlannerFaultName, StatusView } from "@lib/motion-status";
import type { ScanTelemetry } from "./contract";
import { VALID_TARGET, windowShort } from "@lib/scan-limit";
import { residualTitle } from "./residual";
import { SCAN_HZ_DIGITS } from "./scan";

type Eyes = Record<"L" | "R", ScanTelemetry | null>;
type Label = (scan: ScanTelemetry) => string;

const ms = (us: number) => (us / 1000).toFixed(1);
const windowText = (w: ScanTelemetry["windows"][number]) => `${ms(w.t_offset_us)}…${ms(w.t_offset_us + w.pulse_us)}`;
const flying = (eyes: Eyes) => (["L", "R"] as const).flatMap(side => eyes[side] ? [{ side, scan: eyes[side] }] : []);

const REFUSED: Record<PlannerFaultName, string> = {
  Range: "range", Slew: "slew rate", Accel: "acceleration", Shape: "shape", Join: "join", Duration: "duration", Accuracy: "accuracy", Late: "lead time",
};
/** Why nothing flies, in the line under Start: a refused scan by the quantity that is too much. */
export const blockedText = ({ kind, eye, fault, text }: StatusView) =>
  kind === "refused" ? `${eye ? `${eye} ` : ""}refused${fault ? `: ${REFUSED[fault as PlannerFaultName] ?? fault}` : ""}` : `idle — ${text}`;

/** Whole percent. */
export const validText = (fraction: number) => `${Math.round(fraction * 100)}%`;

/** ` · limited by …` and the path error that goes with it, or nothing. */
export const limitText = ({ limited_by, residual }: ScanTelemetry) => !limited_by ? ""
  : ` · limited by ${limited_by}${residual.errorRad === null ? "" : `, residual ${(residual.errorRad * 1000).toFixed(2)} mrad`}`;

const windowShare = (scan: ScanTelemetry) => `window ${scan.windows.map(windowText).join(" + ")} ms, ${validText(scan.valid_fraction)} of the period`;
const shortWindowText = (scan: ScanTelemetry) =>
  `${windowShare(scan)} · target ${VALID_TARGET}% at 1°${limitText(scan)}`;
/** Why this eye's window is too short, or null. */
export const shortWindow = (scan: ScanTelemetry): string | null =>
  windowShort(scan.valid_fraction) ? `Exposure ${shortWindowText(scan)}` : null;

export interface ScanMark { role: "L" | "C" | "R"; state: "ok" | "warning" | "pending" | "fault"; title: string | null }
/** A mark a flying eye: its last edit refused, as expected, below it, still following an edit, or without its camera; and the wide
 *  camera when it has no pictures. `concern` holds for the whole scan. A null title leaves the scan's own; beside an eye
 *  whose window is too short it is this eye's window. */
export function scanMarks({ scans, failed, refused, settling, concern, wideStalled }: {
  scans: Eyes; failed: { role: ScanMark["role"]; title: string }[]; /** Why an edit of an eye was not taken: it flies on as before. */ refused?: Record<"L" | "R", string | null>; settling: boolean; concern: string | null; wideStalled: boolean;
}): ScanMark[] {
  return (["L", "C", "R"] as const).flatMap((role): ScanMark[] => {
    const lost = failed.find((camera) => camera.role === role);
    if (lost) return [{ ...lost, state: "fault" }];
    if (role === "C") return wideStalled ? [{ role, state: "warning", title: "No wide frames" }] : [];
    const scan = scans[role];
    if (!scan) return [];
    if (refused?.[role]) return [{ role, state: "fault", title: `Edit ${refused[role]}\nThe scan flies on as before it` }];
    if (concern) return [{ role, state: "warning", title: concern }];
    if (settling) return [{ role, state: "pending", title: "Settling" }];
    const short = shortWindow(scan);
    if (short) return [{ role, state: "warning", title: short }];
    const other = scans[role === "L" ? "R" : "L"];
    return [scan.residual.clean ? { role, state: "ok", title: other && shortWindow(other) ? `Exposure ${windowShare(scan)}` : null } : { role, state: "warning", title: residualTitle(scan.residual) }];
  });
}

/** Each eye's period, windows and valid share in full, for the hover. */
export const flightTitle = (eyes: Eyes, label: Label) => flying(eyes).map(({ side, scan }) =>
  `${side} ${label(scan)} ${scan.hz.toFixed(SCAN_HZ_DIGITS)} Hz, ${ms(scan.period_us)} ms, ` +
  `exposed ${scan.windows.map(windowText).join(" + ")} ms, ${(scan.valid_fraction * 100).toFixed(1)}% valid${limitText(scan)}`).join("; ");

/** The cameras whose streams failed, each with its device error. */
export const failedCameras = (faults: StreamFaults) => (["L", "C", "R"] as const).flatMap(role =>
  faults[role] ? [{ role, title: streamFaultLines({ [role]: faults[role] })[0].title }] : []);
