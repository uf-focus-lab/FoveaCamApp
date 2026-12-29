// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// How a run's exposures are counted, and when an eye that confirms none is warned of.

import { beforeEach, expect, it, vi } from "vitest";
import type { ExposureRecord } from "core/Motion";
import type { Eye } from "@lib/eyes";
import type { StreamFaults } from "@lib/orchestrator/stream-faults";

const now = vi.hoisted(() => ({ ms: 0, reports: [] as string[] }));
vi.mock("@orchestrator/diagnostics", () => ({ report: (_who: string, what: string) => void now.reports.push(what) }));
vi.mock("@orchestrator/time-align", () => ({ hostNowNs: () => BigInt(now.ms) * 1_000_000n }));
import { createExposureWatch } from "@modules/mirror-link/exposure-watch";

beforeEach(() => { now.ms = 1_000; now.reports.length = 0; });

/** Two eyes at 50 Hz: ten periods and the lead of a new exposure are 210 ms. */
const PERIODS = { L: 20_000, R: 20_000 };
const SILENT_MS = 211;

function make(faults: StreamFaults = {}) {
  const watch = createExposureWatch({ streamFaults: () => faults });
  return {
    watch,
    take: (side: Eye, status: ExposureRecord["status"], change: Partial<ExposureRecord> = {}) =>
      watch.take(side, { id: 7, status, triggerNs: 5n, triggerUs: 1250n, plannedOpenUs: 1000n, ...change } as ExposureRecord),
    /** Checked `ms` later, with the last edit applied at `settledMs`. */
    after(ms: number, settledMs = 0) {
      now.ms += ms;
      watch.check(PERIODS, BigInt(settledMs) * 1_000_000n);
      return watch.read(true).stalled;
    },
  };
}

it("counts each record by how it went; a cancelled one is only the eye's last", () => {
  const { watch, take } = make();
  for (const status of ["Ok", "Late", "Timeout", "Short", "Cancelled"] as const) take("L", status);
  expect(watch.read(true)).toEqual({ running: true, exposures: { ok: 1, late: 1, missed: 1, other: 1 }, lateness_us: 250, stalled: false });
  expect(watch.lastRecord("L")).toMatchObject({ id: 7, status: "Cancelled", trigger_ns: "5", planned_open_us: "1000" });
  expect(watch.lastRecord("R")).toBeUndefined();
});

it("stalls after ten periods without a good exposure, warns once, and ends with the next good one", () => {
  const { take, after } = make();
  take("L", "Ok");
  take("R", "Ok");
  expect(after(200)).toBe(false);
  take("L", "Ok");
  take("R", "Late");
  expect(after(SILENT_MS - 200)).toBe(true);
  expect(after(100)).toBe(true);
  expect(now.reports).toHaveLength(1);
  expect(now.reports[0]).toMatch(/10 periods on R — check/);
  expect([take("R", "Timeout"), take("R", "Ok"), take("R", "Ok")]).toEqual([false, true, false]);
});

it("counts the silence from the eye's first record, and from the last edit", () => {
  const { take, after } = make();
  expect(after(1_000)).toBe(false);
  take("L", "Late");
  const editMs = now.ms + 100;
  expect(after(SILENT_MS, editMs)).toBe(false);
  expect(after(100, editMs)).toBe(true);
});

it("blames no cable for a camera whose stream failed", () => {
  const { take, after } = make({ L: "unplugged" });
  take("L", "Late");
  expect(after(SILENT_MS)).toBe(true);
  expect(now.reports).toEqual([]);
});

it("a new run counts from zero and may warn again; nothing is stalled while no scan runs", () => {
  const { watch, take, after } = make();
  for (let run = 0; run < 2; run++) {
    watch.reset();
    expect(watch.read(true)).toEqual({ running: true, exposures: { ok: 0, late: 0, missed: 0, other: 0 }, lateness_us: 0, stalled: false });
    expect(watch.lastRecord("L")).toBeUndefined();
    expect(after(1_000)).toBe(false);
    take("L", "Late");
    expect(after(SILENT_MS)).toBe(true);
    expect(watch.read(false)).toMatchObject({ running: false, stalled: false });
  }
  expect(now.reports).toHaveLength(2);
});
