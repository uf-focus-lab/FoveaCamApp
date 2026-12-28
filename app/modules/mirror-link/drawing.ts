// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What the views draw of a scan: its paths, zones and windows, in volts and wide pixels.
// spec: docs/spec/application/mirror-link.md#parts

import type { Point2d } from "core/Geometry";
import { EYES, type Eye, type Pos } from "@lib/eyes";
import type { CalibratedTriple } from "@orchestrator/calibration";
import type { ServerSession } from "@orchestrator/runtime";
import type { mirrorLink, ScanRefusal } from "./contract";
import type { EyeRun } from "./eye-run";
import type { Pose } from "./pose";
import { flownPath, nominalScan, planPath, scanScope, scanWindowPaths, type AppliedScan, type EyeScanPlan } from "./scan-program";

/** Points per drawn scan path. */
const SCAN_PATH_SAMPLES = 48;
/** The drawn geometry is published at most 30 times a second. */
const DRAW_INTERVAL_MS = 33;

export function createDrawing(deps: {
  s: ServerSession<typeof mirrorLink>;
  pose: Pose;
  triple(): CalibratedTriple | null;
  /** What each eye flies, while a scan runs. */
  eyes(): Record<Eye, EyeRun> | null;
  planFor(side: Eye): EyeScanPlan;
  /** Warps the views about the pose the drawing is of. */
  pushNominalH(): void;
}) {
  const { s, triple, eyes, planFor, pushNominalH } = deps;
  const { anglesAt, voltsFor, scanCenterAngle } = deps.pose;

  const refusals: Record<Eye, ScanRefusal | null> = { L: null, R: null };
  function setRefusal(side: Eye, refusal: ScanRefusal | null): void {
    if (JSON.stringify(refusals[side]) === JSON.stringify(refusal)) return;
    refusals[side] = refusal;
    s.telemetry({ scan_refused: { ...refusals } });
  }

  /** The scan the planner drew for the eye while running, else the plan on its nominal timing. */
  function drawnScan(side: Eye, plan: EyeScanPlan): { scan: AppliedScan; applied: boolean } {
    const eye = eyes()?.[side];
    if (eye && JSON.stringify(eye.plan.profile) === JSON.stringify(plan.profile)) return { scan: eye.applied, applied: true };
    return { scan: nominalScan(plan), applied: false };
  }

  /** The running path's offsets where they differ from the ones asked for; null otherwise. */
  function flownOffsetsOf(side: Eye): Point2d[] | null {
    const applied = eyes()?.[side].applied;
    return applied && (applied.timing.reach < 1 || refusals[side]) ? flownPath(applied, SCAN_PATH_SAMPLES) : null;
  }

  let drawTimer: ReturnType<typeof setTimeout> | null = null;
  let lastDrawAt = -Infinity;
  /** Draws now, or when the last drawing is `DRAW_INTERVAL_MS` old. */
  function drawSoon(): void {
    if (drawTimer) return;
    const wait = lastDrawAt + DRAW_INTERVAL_MS - performance.now();
    if (wait <= 0) return drawScanGeometry();
    drawTimer = setTimeout(drawScanGeometry, wait);
  }

  function cancelDraw(): void {
    if (drawTimer) clearTimeout(drawTimer);
    drawTimer = null;
  }

  /** The drawable scan geometry: the path per eye in volts (PosPads) and,
   *  calibrated, in wide px with its exposed windows. */
  function drawScanGeometry(): void {
    cancelDraw();
    lastDrawAt = performance.now();
    const t = triple();
    if (!t) {
      s.telemetry({
        scan_path: { L: [], R: [] },
        scan_path_px: [],
        scan_path_closed: false,
        scan_zone: { L: null, R: null },
        scan_zone_px: null,
        scan_flown: { L: null, R: null },
        scan_flown_px: null,
        scan_window_px: [],
        scan_center_px: { x: 0, y: 0 },
        scan_scope: { L: null, R: null },
      });
      return;
    }
    pushNominalH();
    const plans = { L: planFor("L"), R: planFor("R") };
    const drawn = { L: drawnScan("L", plans.L), R: drawnScan("R", plans.R) };
    const paths: Record<Eye, Pos[]> = { L: [], R: [] };
    const zones: Record<Eye, Pos[] | null> = { L: null, R: null };
    const flown: Record<Eye, Pos[] | null> = { L: null, R: null };
    const flownOffsets = { L: flownOffsetsOf("L"), R: flownOffsetsOf("R") };
    for (const side of EYES) {
      const plan = plans[side];
      const path = planPath(plan, SCAN_PATH_SAMPLES);
      const toVolts = (o: Point2d): Pos => voltsFor(anglesAt(o))[side === "L" ? "l" : "r"];
      const projected = path.offsets.map(toVolts);
      flown[side] = flownOffsets[side]?.map(toVolts) ?? null;
      if (path.zone) zones[side] = projected;
      else paths[side] = projected;
    }
    const primary = plans.L;
    const primaryPath = planPath(primary, SCAN_PATH_SAMPLES);
    let pathPx: Point2d[] = [];
    let zonePx: Point2d[] | null = null;
    let flownPx: Point2d[] | null = null;
    let windowPx: Point2d[][] = [];
    let centerPx: Point2d = { x: 0, y: 0 };
    if (t.undistort) {
      const c = scanCenterAngle();
      const px = (o: Point2d): Point2d => t.conv.A2P.C({ x: c.x + o.x, y: c.y + o.y }, false);
      if (primaryPath.zone) zonePx = primaryPath.offsets.map(px);
      else pathPx = primaryPath.offsets.map(px);
      flownPx = flownOffsets.L?.map(px) ?? null;
      windowPx = scanWindowPaths(drawn.L.scan, SCAN_PATH_SAMPLES).map(seg => seg.map(px));
      centerPx = px({ x: 0, y: 0 });
    }
    s.telemetry({
      scan_path: paths,
      scan_path_px: pathPx,
      scan_path_closed: primaryPath.closed && !primaryPath.zone,
      scan_zone: zones,
      scan_zone_px: zonePx,
      scan_flown: flown,
      scan_flown_px: flownPx,
      scan_window_px: windowPx,
      scan_center_px: centerPx,
      scan_scope: {
        L: scanScope(drawn.L.scan, drawn.L.applied),
        R: scanScope(drawn.R.scan, drawn.R.applied),
      },
    });
  }

  return { refusals, setRefusal, drawSoon, cancelDraw, drawScanGeometry };
}

export type Drawing = ReturnType<typeof createDrawing>;
