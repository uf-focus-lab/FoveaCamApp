// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import { rigTargets } from "./helpers/rig-targets";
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

  it("takes the loop rate from the tour, not from a refused or lost first target", async () => {
    const { loopRate } = await import("@modules/multi-fovea/tour-rates");
    const at = (id: string, ms: number) => ({ id, record: { status: "Ok", triggerNs: BigInt(ms) * 1_000_000n } });
    expect(loopRate([at("A", 0), at("B", 10), at("B", 110), at("B", 210)] as never)).toBe(10);
    expect(loopRate([at("A", 0)] as never)).toBeNull();
  });

  it("covers the rate window back from the tour's newest exposure", async () => {
    const { loopRate, tourRates, RATE_WINDOW_MS } = await import("@modules/multi-fovea/tour-rates");
    const at = (id: string, ms: number) => ({ id, record: { status: "Ok", triggerNs: BigInt(ms) * 1_000_000n } });
    const old = [at("A", 0), at("A", 10), at("A", 20)];
    const late = RATE_WINDOW_MS + 1_000;
    const tour = [...old, at("B", late), at("B", late + 100), at("A", late + 150), at("A", late + 200)];
    expect(tourRates(tour as never, "A")).toMatchObject({ hz: 20, maxGapMs: 50 });
    expect(tourRates([...old, at("B", late)] as never, "A").hz).toBeNull();
    expect(loopRate(tour as never)).toBe(20);
  });

  it("shows rates only while an exposure arrived within the window", async () => {
    vi.useFakeTimers();
    try {
      const { effectScope, ref, nextTick } = await import("vue");
      const { useFreshExposures } = await import("@modules/multi-fovea/fresh-exposures");
      const { RATE_WINDOW_MS } = await import("@modules/multi-fovea/tour-rates");
      const at = (visitId: number) => ({ id: "A", record: { status: "Ok", visitId, triggerNs: BigInt(visitId) } });
      const exposures = ref<unknown[]>([]);
      const scope = effectScope();
      const fresh = scope.run(() => useFreshExposures(() => exposures.value as never))!;
      expect(fresh.value).toBe(false);
      exposures.value = [at(1)];
      await nextTick();
      expect(fresh.value).toBe(true);
      vi.advanceTimersByTime(RATE_WINDOW_MS - 1);
      exposures.value = [at(1), at(2)];
      await nextTick();
      vi.advanceTimersByTime(RATE_WINDOW_MS - 1);
      expect(fresh.value).toBe(true);
      exposures.value = [at(1), at(2)];
      await nextTick();
      vi.advanceTimersByTime(1);
      expect(fresh.value).toBe(false);
      scope.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stalls a running tour with no Ok exposure in the window, until the next one", async () => {
    vi.useFakeTimers();
    try {
      const { effectScope, ref, nextTick } = await import("vue");
      const { lastOk } = await import("@modules/multi-fovea/fresh-exposures");
      const { useStalled } = await import("@src/composables/useStalled");
      const { RATE_WINDOW_MS } = await import("@modules/multi-fovea/tour-rates");
      const at = (visitId: number, status: string) => ({ id: "A", record: { status, visitId, triggerNs: BigInt(visitId) } });
      const running = ref(false), exposures = ref<unknown[]>([]);
      const scope = effectScope();
      const stalled = scope.run(() => useStalled(() => running.value, () => lastOk(exposures.value as never)))!;
      vi.advanceTimersByTime(RATE_WINDOW_MS);
      expect(stalled.value).toBe(false);
      running.value = true;
      await nextTick();
      exposures.value = [at(1, "Timeout")];
      await nextTick();
      vi.advanceTimersByTime(RATE_WINDOW_MS);
      expect(stalled.value).toBe(true);
      exposures.value = [at(1, "Timeout"), at(2, "Ok")];
      await nextTick();
      expect(stalled.value).toBe(false);
      vi.advanceTimersByTime(RATE_WINDOW_MS);
      running.value = false;
      await nextTick();
      expect(stalled.value).toBe(false);
      scope.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
