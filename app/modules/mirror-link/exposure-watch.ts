// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// How a run's exposures went, and an eye that confirms none.
// spec: docs/spec/application/mirror-link.md#parts

import type { ExposureRecord } from "core/Motion";
import { EYES, type Eye } from "@lib/eyes";
import type { StreamFaults } from "@lib/orchestrator/stream-faults";
import { report } from "@orchestrator/diagnostics";
import { hostNowNs } from "@orchestrator/time-align";
import type { MotionTelemetry } from "./contract";
import { isSilent, NO_OK_PERIODS } from "@lib/trigger-sync";

export function createExposureWatch({ streamFaults }: {
  /** The cameras whose stream failed: they are told of elsewhere. */
  streamFaults(): StreamFaults;
}) {
  const exposures = { ok: 0, late: 0, missed: 0, other: 0 };
  let latenessUs = 0;
  let stalled = false;
  let warned = false;
  const lastOkNs: Partial<Record<Eye, bigint>> = {};
  /** The run's first record per eye: an exposure was due by then. */
  const firstRecordNs: Partial<Record<Eye, bigint>> = {};
  const lastRecord: Partial<Record<Eye, object>> = {};

  return {
    /** A new run counts from zero. */
    reset(): void {
      exposures.ok = exposures.late = exposures.missed = exposures.other = 0;
      latenessUs = 0;
      stalled = warned = false;
      for (const kept of [lastOkNs, firstRecordNs, lastRecord]) delete kept.L, delete kept.R;
    },

    /** Counts a record of the run; answers whether it ends a stall. */
    take(side: Eye, record: ExposureRecord): boolean {
      lastRecord[side] = {
        id: record.id, request_id: record.requestId, occurrence: record.occurrence, status: record.status,
        trigger_ns: record.triggerNs?.toString() ?? null, planned_open_us: record.plannedOpenUs.toString(),
        pulse_us: record.pulseUs, calibration_id: record.calibrationId, profile: record.profile,
      };
      if (record.status === "Cancelled") return false;
      firstRecordNs[side] ??= hostNowNs();
      if (record.status === "Ok") {
        exposures.ok++;
        lastOkNs[side] = hostNowNs();
        latenessUs = Number(record.triggerUs - record.plannedOpenUs);
        const ends = stalled;
        stalled = false;
        return ends;
      }
      if (record.status === "Late") exposures.late++;
      else if (record.status === "Timeout") exposures.missed++;
      else exposures.other++;
      return false;
    },

    /** An eye that is silent stalls the run, and is warned of once.
     *  `settledNs`: when the last edit was applied in full. */
    check(periodUs: Record<Eye, number>, settledNs: bigint): void {
      const now = hostNowNs();
      const missing = EYES.filter(side => isSilent(lastOkNs[side] ?? firstRecordNs[side], settledNs, now, periodUs[side]));
      stalled = missing.length > 0;
      if (!stalled || warned) return;
      warned = true;
      const faults = streamFaults();
      const silent = missing.filter(side => !faults[side]);
      if (silent.length)
        report("mirror-link", `no fovea exposure confirmed for ${NO_OK_PERIODS} periods on ${silent.join(" and ")} — check trigger/strobe cabling`, "warning");
    },

    read: (running: boolean): MotionTelemetry =>
      ({ running, exposures: { ...exposures }, lateness_us: latenessUs, stalled: running && stalled }),
    lastRecord: (side: Eye) => lastRecord[side],
  };
}
