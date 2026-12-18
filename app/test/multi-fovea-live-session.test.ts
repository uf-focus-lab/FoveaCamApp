// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import type { ExposureRecord, Visit } from "core/Motion";
import type { MultiTrackResult } from "core/Tracker";
import { RollingSession, type LiveRig } from "@modules/multi-fovea/planner/live";
import { MAX_TRACK_AGE_US, rigTargets } from "@modules/multi-fovea/planner/defaults";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";
import type { RollingTelemetry } from "@modules/multi-fovea/contract";
import type { RecordedRoster } from "../../docs/schema/fovea";

vi.mock("@orchestrator/diagnostics", () => ({ report: vi.fn() }));
vi.mock("@modules/multi-fovea/planner/rig-cameras", () => ({
  snapshotVisitCamera: () => ({}),
  restoreVisitCamera: () => {},
  primeVisitCameras: async () => {},
  armVisitCamera: async () => ({ budget: { readoutUs: 900, guardUs: 100 } }),
}));

/** A motion lease that records what the session asks of the planner. */
function fakeLease() {
  const exposure = new Set<(r: ExposureRecord) => void>();
  const lease = {
    lists: [] as Visit[][],
    tracks: [] as [number, unknown][],
    halts: 0,
    released: false,
    refuse: null as string | null,
    refuseOnce: false,
    visits(list: Visit[]) {
      if (lease.refuse) {
        const code = lease.refuse;
        if (lease.refuseOnce) lease.refuse = null;
        throw Object.assign(new Error("refused"), { code });
      }
      lease.lists.push(list);
    },
    setTrack(id: number, sample: unknown) { lease.tracks.push([id, sample]); },
    halt() { lease.halts++; },
    onExposure(fn: (r: ExposureRecord) => void) { exposure.add(fn); return () => exposure.delete(fn); },
    onFault: () => () => {},
    async release() { lease.released = true; },
    emit(record: ExposureRecord) { for (const fn of exposure) fn(record); },
  };
  return lease;
}

const camera = () => ({
  camera: { gain_auto_available: false, gain_available: false, gain_range: { min: 0, max: 24 } },
  async reconfigure(fn: () => void) { fn(); },
});

function rig(lease: ReturnType<typeof fakeLease>, wide?: LiveRig["wide"]) {
  const published: RollingTelemetry[] = [];
  const rosters: RecordedRoster[] = [];
  const deps: LiveRig = {
    leases: { L: camera(), R: camera() } as unknown as LiveRig["leases"],
    acquireMotion: async () => ({ lease: lease as never, dispose: () => {} }),
    V2A: { L: v => v, R: v => v },
    baselineMm: 60,
    gains: { L: { min: 0, max: 24, value: 0 }, R: { min: 0, max: 24, value: 0 } },
    wide,
    busy: () => null,
    acquirePreviews: async () => {},
    releasePreviews: () => {},
    publish: status => published.push(status),
    roster: snapshot => rosters.push(snapshot),
  };
  return { deps, published, rosters, last: () => published.at(-1)! };
}

function record(visitId: number, cameras: ("L" | "R")[]): ExposureRecord {
  return { id: visitId, visitId, cameras, status: "Ok" } as unknown as ExposureRecord;
}

describe("multi-fovea tour on the motion lease", () => {
  it("sends the three-target tour, re-sends on edits, and releases the lease on stop", async () => {
    const lease = fakeLease();
    const { deps, last, rosters } = rig(lease);
    const session = new RollingSession(deps);
    expect(await session.start(rigTargets())).toEqual({ ok: true });
    expect(last().phase).toBe("running");
    expect(lease.lists).toHaveLength(1);
    const tour = lease.lists[0];
    expect(tour.map(v => v.eye)).toEqual(["both", "L", "R"]);
    expect(tour.map(v => v.cameras)).toEqual([["L", "R"], ["L"], ["R"]]);
    expect(tour[1].shape).toBeDefined();
    expect(rosters.at(-1)!.targets.map(t => [t.id, t.eyes])).toEqual([["A", "both"], ["B", "L"], ["C", "R"]]);

    const paused = rigTargets().map(t => t.id === "B" ? { ...t, enabled: false } : t);
    expect(session.update(paused).ok).toBe(true);
    expect(lease.lists.at(-1)!.map(v => v.cameras)).toEqual([["L", "R"], ["R"]]);
    expect(rosters.at(-1)!.targets.find(t => t.id === "B")!.enabled).toBe(false);

    lease.emit(record(lease.lists.at(-1)![0].id!, ["L", "R"]));
    expect(session.targetOf(record(lease.lists.at(-1)![0].id!, ["L", "R"]))).toBe("A");
    expect(last().exposures.at(-1)).toMatchObject({ id: "A", paired: true });

    await session.stop();
    expect(lease.released).toBe(true);
    expect(last().phase).toBe("idle");
    expect(rosters.at(-1)!.targets).toEqual([]);
  });

  it("names a refused edit on its target and keeps the running tour", async () => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    const session = new RollingSession(deps);
    await session.start(rigTargets());
    const running = lease.lists.at(-1)!;
    lease.emit(record(running[0].id!, ["L", "R"]));

    lease.refuse = "Unreachable";
    lease.refuseOnce = true;
    const moved = rigTargets().map(t => t.id === "C" ? { ...t, location: { kind: "fixed" as const, angle: { x: 0.02, y: 0 } } } : t);
    session.update(moved);
    expect(lease.lists.at(-1)).toBe(running);
    expect(lease.halts).toBe(0);
    expect(Object.keys(last().faults)).toEqual(["C"]);
    expect(last().phase).toBe("running");

    lease.refuse = null;
    session.update(rigTargets());
    lease.emit(record(lease.lists.at(-1)![0].id!, ["L", "R"]));
    expect(last().faults).toEqual({});
    await session.stop();
    expect(lease.released).toBe(true);
  });

  it("refuses to start when the planner refuses the first tour, and releases the lease", async () => {
    const lease = fakeLease();
    lease.refuse = "Unreachable";
    const { deps, last } = rig(lease);
    const result = await new RollingSession(deps).start(rigTargets());
    expect(result.ok).toBe(false);
    expect(lease.released).toBe(true);
    expect(last().phase).toBe("idle");
  });

  it("streams tracker updates to the planner as track samples", async () => {
    const lease = fakeLease();
    let armed = "";
    const wide: NonNullable<LiveRig["wide"]> = {
      size: { width: 640, height: 480 },
      arm: key => { armed = key; },
      disarm: () => {},
      toAngle: p => ({ x: (p.x - 320) * 1e-4, y: (p.y - 240) * 1e-4 }),
    };
    const { deps } = rig(lease, wide);
    const moving: TargetDefinition = {
      id: "M", label: "Moving", enabled: true, eyes: "L", distanceMm: null,
      location: { kind: "track", roi: { x: 300, y: 220, width: 40, height: 40 }, aimOffset: { x: 0, y: 0 },
        maxAgeUs: MAX_TRACK_AGE_US, maxSpeedRadS: 0.5 },
      program: { kind: "object", exposureUs: 2_000 },
    };
    const session = new RollingSession(deps);
    expect(await session.start([moving])).toEqual({ ok: true });
    expect(armed).not.toBe("");
    const batch = (atNs: bigint, x: number): MultiTrackResult => ({
      deviceTimestamp: atNs,
      targets: [{ id: armed, ok: true, kernel: "kcf", bbox: { x, y: 220, width: 40, height: 40 } }],
    }) as unknown as MultiTrackResult;
    session.onTrackBatch(batch(1_000_000_000n, 300), null);
    session.onTrackBatch(batch(1_010_000_000n, 302), null);
    expect(lease.tracks.length).toBeGreaterThan(0);
    const [trackId, sample] = lease.tracks.at(-1)! as [number, { atNs: bigint; maxAgeUs: number }];
    expect(sample.atNs).toBe(1_010_000_000n);
    expect(sample.maxAgeUs).toBe(MAX_TRACK_AGE_US);
    expect(lease.lists.at(-1)!.some(v => "track" in v.target && v.target.track === trackId)).toBe(true);
    await session.stop();
    expect(lease.released).toBe(true);
  });
});
