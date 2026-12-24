// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { failedCameras, flightTitle, scanRows } from "@modules/mirror-link/scan-status";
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

  it("lists failed cameras by letter", () => {
    expect(failedCameras({ R: "x", L: "y", C: "z" })).toBe("L C R");
    expect(failedCameras({ C: "z" })).toBe("C");
  });
});
