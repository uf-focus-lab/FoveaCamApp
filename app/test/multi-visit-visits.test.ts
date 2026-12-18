// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { scanWindowUs, scheduledProfile } from "@modules/multi-fovea/planner/scan";
import { CODE_DEADLINE_PERIODS, targetVisit, type VisitContext } from "@modules/multi-fovea/planner/visits";

const ORIGIN_NS = 5_000_000_000n;
const ctx: VisitContext = { originNs: ORIGIN_NS, aim: t => t.location.kind === "fixed"
  ? { kind: "angles", angle: t.location.angle, distanceMm: null } : undefined };

function targets(edit: (defs: ReturnType<typeof rigTargets>) => void = () => {}) {
  const defs = rigTargets();
  edit(defs);
  const roster = new TargetRoster();
  roster.sync(defs);
  return (id: string) => roster.get(id)!;
}

describe("tour visits", () => {
  it("gives a stereo object one pulse while the eyes match and each eye its own once they differ", () => {
    const equal = targetVisit(targets()("A"), 1, ctx)!;
    expect(equal).toMatchObject({ pulseUs: 2_000, dwellUs: 2_000 });
    expect(equal.settleUs).toBeUndefined();
    const unequal = targets(defs => {
      const p = defs[0].program;
      if (p.kind === "object") p.rightExposureUs = 5_000;
    })("A");
    expect(targetVisit(unequal, 1, ctx)).toMatchObject({ pulseUs: [2_000, 5_000], dwellUs: 5_000 });
  });

  it("gives a right-eye mono object the right-eye exposure", () => {
    const mono = targets(defs => {
      defs[0].eyes = "R";
      const p = defs[0].program;
      if (p.kind === "object") p.rightExposureUs = 3_000;
    })("A");
    expect(targetVisit(mono, 1, ctx)).toMatchObject({ eye: "R", pulseUs: 3_000 });
  });

  it("opens ring and strip windows on their code boundary within a one-period deadline", () => {
    const get = targets();
    for (const id of ["B", "C"]) {
      const target = get(id);
      if (target.program.kind === "object") throw new Error("scan expected");
      const { periodUs, fromUs } = scanWindowUs(scheduledProfile(target.program));
      const visit = targetVisit(target, 1, ctx)!;
      expect(visit.codePeriodUs).toBe(periodUs);
      expect(visit.codeAnchorNs).toBe(BigInt(visit.phaseAnchorNs!) + BigInt(fromUs * 1000));
      expect(visit.deadlineUs).toBe(CODE_DEADLINE_PERIODS * periodUs);
      expect(visit.settleUs).toBeUndefined();
      expect(visit.pulseUs).toBeUndefined();
    }
  });
});

describe("tour rates", () => {
  it("counts deadline skips apart from failures and keeps them out of the rate", async () => {
    const { tourRates } = await import("@modules/multi-fovea/tour-rates");
    const at = (ms: number, status = "Ok") => ({ id: "B", record: { status, triggerNs: status === "Skipped" ? null : BigInt(ms) * 1_000_000n } });
    const rates = tourRates([at(0), at(10), at(0, "Skipped"), at(20), at(25, "Late")] as never, "B");
    expect(rates).toEqual({ hz: 120, maxGapMs: 10, failed: 1, skipped: 1 });
  });
});
