// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the mirror leaves of a scan asked for, and how both scanning apps read
// it out.
// spec: docs/spec/application/mirror-link.md#scan-patterns

export type ScanResidual = {
  /** Size flown as a part of the size asked for. */
  reach: number;
  /** Part of the size asked for that the exposure windows cover, a row's average; null where it is not computed. */
  span: number | null;
  /** The mirror's largest predicted departure from its path in the window, ringing included; null where it is not modelled. */
  errorRad: number | null;
  /** In fovea pixels; null also without a fovea focal length. */
  errorPx: number | null;
  /** The ringing is within SCAN_TOLERANCE_D. */
  settled: boolean;
  /** Settled, at the size asked for. */
  clean: boolean;
};

/** The planner's scan tolerance, d (kernel `Tolerance::scan_d`): half a fovea pixel. */
export const SCAN_TOLERANCE_D = 3;
/** Ringing past this many fovea pixels is emphasized. */
const STRONG_PX = 5;

export function scanResidual(
  { reach, span = null, errorRad, errorD, focalPx }:
    { reach: number; span?: number | null; errorRad: number | null; errorD: number; focalPx: number | null },
): ScanResidual {
  const settled = errorD <= SCAN_TOLERANCE_D;
  return { reach, span, errorRad, errorPx: errorRad === null || focalPx === null ? null : errorRad * focalPx, settled, clean: settled && reach >= 1 };
}

/** Rounded down, so only a full size reads 100%. */
export const reachText = (reach: number) => `${Math.floor(reach * 100 + 1e-6)}%`;

export function ringingText({ errorRad, errorPx }: ScanResidual): string {
  if (errorRad === null) return "—";
  const [value, unit] = errorPx === null ? [errorRad * 180_000 / Math.PI, "mdeg"] : [errorPx, "px"];
  return `${value.toFixed(value < 1000 ? 1 : 0)} ${unit}`;
}

export const strongRinging = ({ errorPx }: ScanResidual) => errorPx !== null && errorPx > STRONG_PX;

export const residualTitle = (r: ScanResidual) => [`Ringing ${ringingText(r)}`, `Amplitude ${reachText(r.reach)}`,
  ...(r.span === null ? [] : [`Span ${reachText(r.span)}`])].join(" · ");
