// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { statusView } from "@lib/motion-status";
import { blockedText, failedCameras, flightTitle, scanMarks, shortWindow } from "@modules/mirror-link/scan-status";
import { scanResidual } from "@modules/mirror-link/residual";
import type { ScanTelemetry } from "@modules/mirror-link/contract";

const scan = (patch: Partial<ScanTelemetry> = {}) => ({
  hz: 47.25, period_us: 21_164, windows: [{ t_offset_us: 3200, pulse_us: 14_900 }], valid_fraction: 0.704, residual: { clean: true, errorRad: null }, ...patch,
}) as ScanTelemetry;
const label = () => "Sawtooth";

describe("scan status", () => {
  const marks = (patch: Partial<Parameters<typeof scanMarks>[0]>) =>
    scanMarks({ scans: { L: scan(), R: scan() }, failed: [], settling: false, concern: null, wideStalled: false, ...patch }).map(({ role, state }) => `${role} ${state}`);

  it("marks each flying eye as expected, below it, or following an edit", () => {
    expect(marks({})).toEqual(["L ok", "R ok"]);
    expect(marks({ scans: { L: null, R: scan() } })).toEqual(["R ok"]);
    expect(marks({ scans: { L: scan({ valid_fraction: .47 }), R: scan({ residual: scanResidual({ reach: .9, departures: [], focalPx: null }) }) } })).toEqual(["L warning", "R warning"]);
    expect(marks({ settling: true })).toEqual(["L pending", "R pending"]);
    expect(marks({ settling: true, concern: "No exposure for ten periods" })).toEqual(["L warning", "R warning"]);
  });

  it("marks the eye whose edit was refused, whatever its scan does", () => {
    expect(marks({ refused: { L: "refused", R: null } })).toEqual(["L fault", "R ok"]);
    expect(marks({ refused: { L: "refused", R: null }, settling: true })).toEqual(["L fault", "R pending"]);
  });

  it("marks a camera without pictures in its own place", () => {
    expect(marks({ failed: failedCameras({ L: "x", C: "z" }) })).toEqual(["L fault", "C fault", "R ok"]);
    expect(marks({ scans: { L: null, R: null }, wideStalled: true })).toEqual(["C warning"]);
  });

  it("leaves the windows and the period to the hover", () => {
    const eyes = { L: scan({ windows: [{ t_offset_us: 0, pulse_us: 1000 }, { t_offset_us: 2000, pulse_us: 1000 }] }), R: null };
    expect(flightTitle(eyes, label)).toBe("L Sawtooth 47.25 Hz, 21.2 ms, exposed 0.0…1.0 + 2.0…3.0 ms, 70.4% valid");
  });

  it("marks a window under half the period, by the percent it shows", () => {
    const at = (valid_fraction: number) => shortWindow(scan({ valid_fraction }));
    expect(at(0.47)).toBe("Exposure window 3.2…18.1 ms, 47% of the period · target 50% at 1°");
    expect(at(0.496)).toBeNull();
  });

  it("says in the hover which limit shortens the window, and the path error", () => {
    const eyes = { L: scan({ valid_fraction: .252, limited_by: "slew", residual: { errorRad: 5.56e-4 } as ScanTelemetry["residual"] }), R: null };
    expect(shortWindow(eyes.L)).toMatch(/at 1° · limited by slew, residual 0\.56 mrad$/);
    expect(flightTitle(eyes, label)).toMatch(/valid · limited by slew, residual 0\.56 mrad$/);
  });

  it("names each failed camera with its own error", () => {
    expect(failedCameras({ R: "x", L: "y", C: "z" }).map(({ role }) => role)).toEqual(["L", "C", "R"]);
    expect(failedCameras({ C: "z" })).toEqual([{ role: "C", title: "Center camera failed: z" }]);
  });

  it("names a refused scan by the quantity, and any other stop as idle", () => {
    const text = (status: Parameters<typeof statusView>[0]) => blockedText(statusView(status));
    expect(text({ kind: "refused", fault: "Slew", eye: "L" })).toBe("L refused: slew rate");
    expect(text({ kind: "refused", fault: "Accel" })).toBe("refused: acceleration");
    expect(text({ kind: "noFrame", eye: "R" })).toBe("idle — R no frame");
  });
});
