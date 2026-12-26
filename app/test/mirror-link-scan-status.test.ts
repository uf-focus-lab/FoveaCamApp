// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { failedCameras, flightTitle, scanRows, shortWindows } from "@modules/mirror-link/scan-status";
import type { ScanTelemetry } from "@modules/mirror-link/contract";

const scan = (patch: Partial<ScanTelemetry> = {}) => ({
  hz: 47.25, period_us: 21_164, windows: [{ t_offset_us: 3200, pulse_us: 14_900 }], valid_fraction: 0.704, ...patch,
}) as ScanTelemetry;
const label = () => "Sawtooth";

describe("scan status", () => {
  it("reads one row while both eyes read the same", () => {
    expect(scanRows({ L: scan(), R: scan() }, label)).toEqual([["Sawtooth", "47.25 Hz", "3.2…18.1 ms", "70%"]]);
    expect(scanRows({ L: null, R: scan() }, label)).toHaveLength(1);
    expect(scanRows({ L: null, R: null }, label)).toEqual([]);
  });

  it("gives each eye its row when any value differs, within the status width", () => {
    const rows = scanRows({ L: scan(), R: scan({ hz: 10, windows: [{ t_offset_us: 10_200, pulse_us: 87_900 }], valid_fraction: 1 }) }, label);
    expect(rows.map(row => row[0])).toEqual(["L", "R"]);
    for (const row of rows) expect(row.join(" ").length).toBeLessThanOrEqual(38);
  });

  it("counts several windows and leaves them, with the period, to the hover", () => {
    const eyes = { L: scan({ windows: [{ t_offset_us: 0, pulse_us: 1000 }, { t_offset_us: 2000, pulse_us: 1000 }] }), R: null };
    expect(scanRows(eyes, label)[0][2]).toBe("2 windows");
    expect(flightTitle(eyes, label)).toBe("L Sawtooth 47.25 Hz, 21.2 ms, exposed 0.0…1.0 + 2.0…3.0 ms, 70.4% valid");
  });

  it("marks a window under half the period, by the percent it shows", () => {
    const at = (valid_fraction: number) => scan({ valid_fraction });
    expect(shortWindows({ L: at(0.47), R: at(0.496) }, label)).toEqual(["L exposure window 3.2…18.1 ms, 47% of the period · target 50% at 1°", null]);
    expect(shortWindows({ L: at(0.47), R: at(0.47) }, label)).toHaveLength(1);
    expect(shortWindows({ L: at(0.47), R: at(0.3) }, label, { L: "x" })).toEqual([expect.stringMatching(/^R .*30%/)]);
  });

  it("says in the hover which limit shortens the window, and the path error", () => {
    const eyes = { L: scan({ valid_fraction: .252, limited_by: "slew", residual: { errorRad: 5.56e-4 } as ScanTelemetry["residual"] }), R: null };
    expect(shortWindows(eyes, label)[0]).toMatch(/at 1° · limited by slew, residual 0\.56 mrad$/);
    expect(flightTitle(eyes, label)).toMatch(/valid · limited by slew, residual 0\.56 mrad$/);
  });

  it("names each failed camera with its own error", () => {
    expect(failedCameras({ R: "x", L: "y", C: "z" }).map(({ role }) => role)).toEqual(["L", "C", "R"]);
    expect(failedCameras({ C: "z" })).toEqual([{ role: "C", title: "Center camera failed: z" }]);
  });

  it("keeps the healthy eye's row, led by its letter, when the other camera failed", () => {
    const eyes = { L: scan(), R: scan() };
    expect(scanRows(eyes, label, { L: "x" })).toEqual([["R", "Sawtooth", "47.25 Hz", "3.2…18.1 ms", "70%"]]);
    expect(scanRows(eyes, label, { C: "x" })).toEqual(scanRows(eyes, label));
    expect(scanRows(eyes, label, { L: "x", R: "y" })).toEqual([]);
  });
});
