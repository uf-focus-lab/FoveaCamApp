// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What the views draw of a scan: paths, zones and windows, in volts and in wide pixels.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SCAN_PROFILE, type ScanProfile } from "@modules/mirror-link/contract";
import { createDrawing } from "@modules/mirror-link/drawing";
import { eyeScanPlan, nominalScan } from "@modules/mirror-link/scan-program";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => void vi.useRealTimers());

const DEG = Math.PI / 180;
type Point = { x: number; y: number };
const CENTER = { x: .02, y: -.01 };
const angle = (o: Point) => ({ x: CENTER.x + o.x, y: CENTER.y + o.y });
/** The right eye's volts are the left's, mirrored. */
const volts = { L: (o: Point) => ({ x: 100 * angle(o).x, y: 100 * angle(o).y }), R: (o: Point) => ({ x: -100 * angle(o).x, y: 100 * angle(o).y }) };
const px = (o: Point) => ({ x: 1000 * angle(o).x, y: 1000 * angle(o).y });

/** `drawn` counts the drawings; `flies` puts a scan of the profiles in the air at part of its size. */
function make({ camera = true, calibrated = true } = {}) {
  const profiles = { L: { ...DEFAULT_SCAN_PROFILE, scan_amp: 1 }, R: { ...DEFAULT_SCAN_PROFILE, scan_amp: 1 } };
  const telemetry: any = {}, is = { drawn: 0 };
  let eyes: any = null;
  const planFor = (side: "L" | "R") => eyeScanPlan(profiles[side]);
  const drawing = createDrawing({
    s: { telemetry: (patch: object) => void Object.assign(telemetry, patch) },
    pose: {
      anglesAt: (o: Point) => ({ l: o, r: o }),
      voltsFor: ({ l, r }: { l: Point; r: Point }) => ({ l: volts.L(l), r: volts.R(r) }),
      scanCenterAngle: () => CENTER,
    },
    triple: () => camera ? { undistort: calibrated ? {} : null, conv: { A2P: { C: ({ x, y }: Point) => ({ x: 1000 * x, y: 1000 * y }) } } } : null,
    eyes: () => eyes, planFor,
    pushNominalH: () => void is.drawn++,
  } as unknown as Parameters<typeof createDrawing>[0]);
  return {
    drawing, telemetry, is,
    draw(set: Partial<ScanProfile> = {}, sides: ("L" | "R")[] = ["L", "R"]) {
      for (const side of sides) Object.assign(profiles[side], set);
      drawing.drawScanGeometry();
      return telemetry;
    },
    flies(reach: number) {
      const eye = (side: "L" | "R") => {
        const plan = planFor(side), applied = nominalScan(plan);
        return { plan, applied: { ...applied, timing: { ...applied.timing, reach } } };
      };
      eyes = { L: eye("L"), R: eye("R") };
    },
  };
}

describe("the drawn scan", () => {
  it("is each eye's path in volts and the left one's in pixels, with its window and center", () => {
    const shown = make().draw();
    expect([shown.scan_path.L.length, shown.scan_path.R.length, shown.scan_path_px.length, shown.scan_window_px.length]).toEqual([48, 48, 48, 1]);
    const start = { x: shown.scan_path_px[0].x / 1000 - CENTER.x, y: shown.scan_path_px[0].y / 1000 - CENTER.y };
    expect(Math.hypot(start.x, start.y)).toBeCloseTo(DEG, 9);
    for (const side of ["L", "R"] as const) {
      expect(shown.scan_path[side][0].x).toBeCloseTo(volts[side](start).x, 9);
      expect(shown.scan_path[side][0].y).toBeCloseTo(volts[side](start).y, 9);
    }
    expect(shown.scan_center_px).toEqual(px({ x: 0, y: 0 }));
  });

  it("is closed only as an ellipse of some width", () => {
    const { draw } = make();
    const closed = [1, .4, 0].map(scan_ratio => draw({ scan_ratio }).scan_path_closed);
    expect([...closed, draw({ scan_mode: "sawtooth", scan_ratio: 1 }).scan_path_closed]).toEqual([true, true, false, false]);
  });

  it("keeps its center at amplitude 0", () => {
    expect(make().draw({ scan_amp: 0 }).scan_center_px).toEqual(px({ x: 0, y: 0 }));
  });

  it("has no pixels without a wide calibration, and is empty without cameras", () => {
    expect(make({ calibrated: false }).draw()).toMatchObject({
      scan_path: { L: expect.objectContaining({ length: 48 }) }, scan_path_px: [], scan_window_px: [], scan_center_px: { x: 0, y: 0 },
    });
    expect(make({ camera: false }).draw()).toMatchObject({ scan_path: { L: [], R: [] }, scan_path_px: [], scan_scope: { L: null, R: null } });
  });

  it("is a Snake's outer corners, for each eye that flies one", () => {
    const { draw } = make(), x = 1.2 * DEG, y = .8 * DEG;
    const corners = [{ x: -x, y: -y }, { x, y: -y }, { x, y }, { x: -x, y }];
    expect(draw({ scan_mode: "zigzag", zigzag_rows: 8, zigzag_amp_x: 1.2, zigzag_amp_y: .8 })).toMatchObject({
      scan_zone: { L: corners.map(volts.L), R: corners.map(volts.R) }, scan_zone_px: corners.map(px),
      scan_path: { L: [], R: [] }, scan_path_px: [], scan_window_px: [],
    });
    const mixed = draw({ scan_mode: "ellipse" }, ["L"]);
    expect([mixed.scan_zone, mixed.scan_zone_px]).toEqual([{ L: null, R: corners.map(volts.R) }, null]);
    expect([mixed.scan_path.L.length, mixed.scan_path_px.length]).toEqual([48, 48]);
  });

  it("shows what flies only where that differs: smaller, or after a refusal", () => {
    const { drawing, draw, flies } = make();
    flies(1);
    expect(draw()).toMatchObject({ scan_flown: { L: null, R: null }, scan_flown_px: null });
    flies(.5);
    const { scan_flown, scan_flown_px, scan_path_px } = draw();
    expect([scan_flown.L.length, scan_flown.R.length]).toEqual([49, 49]);
    expect(scan_flown_px[0].x - px({ x: 0, y: 0 }).x).toBeCloseTo((scan_path_px[0].x - px({ x: 0, y: 0 }).x) / 2, 9);
    flies(1);
    drawing.setRefusal("R", { fault: "Range" } as any);
    const refused = draw({ scan_amp: 2 });
    expect([refused.scan_flown.L, refused.scan_flown.R.length]).toEqual([null, 49]);
  });
});

it("draws at most every 33 ms, the last of many edits once, and nothing once cancelled", () => {
  const { drawing, is } = make();
  for (let i = 0; i < 5; i++) drawing.drawSoon();
  expect(is.drawn).toBe(1);
  vi.advanceTimersByTime(32);
  expect(is.drawn).toBe(1);
  vi.advanceTimersByTime(1);
  expect(is.drawn).toBe(2);
  drawing.drawSoon();
  drawing.cancelDraw();
  vi.advanceTimersByTime(100);
  expect(is.drawn).toBe(2);
});
