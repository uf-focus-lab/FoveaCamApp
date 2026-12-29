// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import type { ExposureRecord, Visit } from "core/Motion";
import type { MultiTrackResult } from "core/Tracker";
import { Protocol } from "core/Controller";
import { RollingSession, type LiveRig } from "@modules/multi-fovea/planner/live";
import { MAX_TRACK_AGE_US } from "@modules/multi-fovea/planner/defaults";
import { rigTargets } from "./helpers/rig-targets";
import { tourJumps } from "@modules/multi-fovea/planner/jumps";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";
import type { TrackFeedParams } from "@modules/multi-fovea/planner/tracking";
import type { RollingTelemetry } from "@modules/multi-fovea/contract";
import type { LeaseFault } from "@orchestrator/motion-node";
import { report } from "@orchestrator/diagnostics";
import { targetFaultTitle, tourFaultTitle } from "@modules/multi-fovea/fault-title";
import type { RecordedRoster } from "../../docs/schema/fovea";

vi.mock("@orchestrator/diagnostics", () => ({
  report: vi.fn(),
  span: vi.fn(),
  guarded: (_scope: string, fn: () => void) => fn(),
}));
vi.mock("@orchestrator/camera-settings", () => ({
  holdTriggeredCameras: () => ({ restore: async () => [], restoreOrThrow: async () => {} }),
  armVisitCameras: async () => {
    const armed = { budget: { readoutUs: 900, guardUs: 100 } };
    return { L: armed, R: armed };
  },
}));

/** A motion lease that records what the session asks of the planner. */
function fakeLease() {
  const exposure = new Set<(r: ExposureRecord) => void>();
  const faults = new Set<(f: LeaseFault) => void>();
  const lease = {
    attempts: 0,
    lists: [] as Visit[][],
    options: [] as unknown[],
    tracks: [] as [number, unknown][],
    attached: new Map<number, unknown>(),
    events: [] as string[],
    halts: 0,
    released: false,
    readout: [] as unknown[],
    refuse: null as string | null,
    /** Refuses the first visit the predicate names, with its index. */
    refuseVisit: null as ((visit: Visit) => boolean) | null,
    visits(list: Visit[], options?: unknown) {
      lease.attempts++;
      if (lease.refuse) throw Object.assign(new Error("refused"), { code: lease.refuse });
      const index = lease.refuseVisit ? list.findIndex(lease.refuseVisit) : -1;
      if (index >= 0) throw Object.assign(new Error(`visits refused: Shape at visit ${index}`), { code: "Shape", index });
      lease.lists.push(list);
      lease.options.push(options);
    },
    async prepareVisits() { return true; },
    setReadout(readout: unknown) { lease.readout.push(readout); },
    setTrack(id: number, sample: unknown) { lease.tracks.push([id, sample]); },
    attachTrackSource(id: number, source: unknown) {
      lease.attached.set(id, source);
      lease.events.push(`attach ${id}`);
      return () => lease.attached.delete(id);
    },
    dropTrack(id: number) {
      lease.attached.delete(id);
      lease.events.push(`drop ${id}`);
    },
    halt() { lease.halts++; },
    onExposure(fn: (r: ExposureRecord) => void) { exposure.add(fn); return () => exposure.delete(fn); },
    onFault(fn: (f: LeaseFault) => void) { faults.add(fn); return () => faults.delete(fn); },
    async release() {
      lease.released = true;
      lease.events.push("release");
    },
    emit(record: ExposureRecord) { for (const fn of exposure) fn(record); },
    fault(fault: LeaseFault) { for (const fn of faults) fn(fault); },
  };
  return lease;
}

/** An edit's tour is prepared off the thread, then sent. */
const realTimeout = setTimeout;
const toured = () => new Promise(resolve => realTimeout(resolve, 5));

const camera = () => ({
  camera: { gain_auto_available: false, gain_available: false, gain_range: { min: 0, max: 24 } },
  async reconfigure(fn: () => void) { fn(); },
});

const visitNamed = vi.fn();

function rig(lease: ReturnType<typeof fakeLease>, wide?: LiveRig["wide"]) {
  const published: RollingTelemetry[] = [];
  const rosters: RecordedRoster[] = [];
  const deps: LiveRig = {
    leases: { L: camera(), R: camera() } as unknown as LiveRig["leases"],
    acquireMotion: async () => ({ lease: lease as never, release: () => lease.release() }),
    V2A: { L: v => v, R: v => v },
    baselineMm: 60,
    gains: { L: { min: 0, max: 24, value: 0 }, R: { min: 0, max: 24, value: 0 } },
    wide,
    busy: () => null,
    acquirePreviews: async () => {},
    releasePreviews: () => {},
    publish: status => published.push(status),
    roster: snapshot => rosters.push(snapshot),
    visitNamed,
  };
  return { deps, published, rosters, last: () => published.at(-1)! };
}

function record(visitId: number, cameras: ("L" | "R")[], status = "Ok"): ExposureRecord {
  return { id: visitId, visitId, cameras, status, reason: status === "Skipped" ? "deadline" : null,
    left: null, right: null } as unknown as ExposureRecord;
}

describe("multi-fovea tour on the motion lease", () => {
  it("sends the tour's jump and quality, re-sends when they change, and publishes each hop", async () => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    let jumps = tourJumps(0, 1);
    deps.tourJumps = () => jumps;
    const session = new RollingSession(deps);
    await session.start(rigTargets());
    expect(lease.options[0]).toEqual({ repeat: true, jumpUs: 0, quality: 1 });
    jumps = tourJumps(1.5, 0.05);
    session.retune();
    await toured();
    expect(lease.options.at(-1)).toEqual({ repeat: true, jumpUs: 1500, quality: 0.05 });
    session.retune();
    await toured();
    expect(lease.options).toHaveLength(2);
    const ring = lease.lists[0][1];
    const eyes = { left: { reach: 1, residualRad: 1e-5 }, right: { reach: .94, residualRad: 4e-4 } };
    lease.emit({ ...record(ring.id!, ["L", "R"]), ...eyes, jumpUs: 1500, strayRad: 2e-5, jumpBound: "code" } as unknown as ExposureRecord);
    expect(last().hops?.B).toEqual({ jumpUs: 1500, strayRad: 2e-5, bound: "code",
      residual: { reach: .94, span: null, errorRad: 4e-4, errorPx: null, settled: true, clean: false } });
    lease.emit({ ...record(ring.id!, ["L", "R"]), ...eyes, jumpUs: 1500, strayRad: 5e-4 } as unknown as ExposureRecord);
    expect(last().hops?.B?.residual).toMatchObject({ errorRad: 5e-4 });
    const loose = { reach: 1, residualRad: 5 / Protocol.Limits.D_PER_VOLT };
    lease.emit({ ...record(ring.id!, ["L", "R"]), left: eyes.left, right: loose, jumpUs: 1500 } as unknown as ExposureRecord);
    expect(last().hops?.B?.residual).toMatchObject({ reach: 1, settled: false, clean: false });
    await session.stop();
  });

  it("sends the tour in hand, then only the newest one asked for meanwhile", async () => {
    const lease = fakeLease();
    const session = new RollingSession(rig(lease).deps);
    await session.start(rigTargets());
    const searches: PromiseWithResolvers<boolean>[] = [];
    lease.prepareVisits = () => {
      const search = Promise.withResolvers<boolean>();
      searches.push(search);
      return search.promise;
    };
    const amplitude = (scan_amp: number) => session.update(rigTargets().map(t => t.program.kind === "ring"
      ? { ...t, program: { ...t.program, profile: { ...t.program.profile, scan_amp } } } : t));
    const flownRing = () => JSON.stringify(lease.lists.at(-1)![1].shape);
    amplitude(1.1);
    await toured();
    for (const amp of [1.2, 1.3, 1.4]) amplitude(amp);
    await toured();
    expect([searches.length, lease.lists.length]).toEqual([1, 1]);
    searches[0].resolve(true);
    await toured();
    expect([searches.length, lease.lists.length]).toEqual([2, 2]);
    const inHand = flownRing();
    searches[1].resolve(true);
    await toured();
    expect([searches.length, lease.lists.length]).toEqual([2, 3]);
    expect(flownRing()).not.toBe(inHand);
    await session.stop();
  });

  it("draws the mirror paths of the enabled targets only", async () => {
    const lease = fakeLease();
    const session = new RollingSession(rig(lease).deps);
    const targets = rigTargets();
    await session.start(targets);
    const eye = { riseUs: 0n, fallUs: 2n, mirror: [{ tUs: 0n, x: 0, y: 0 }, { tUs: 2n, x: 1, y: 1 }] };
    for (const visit of lease.lists[0]) lease.emit({ ...record(visit.id!, ["L", "R"]), left: eye, right: eye } as unknown as ExposureRecord);
    const drawn = () => session.mirrorPaths((_, angles) => angles).L.map(p => p.id);
    expect(drawn()).toEqual(["A", "B"]);
    expect(session.mirrorPaths((_, angles) => angles).L.every(p => !p.asked)).toBe(true);
    const small = { ...eye, reach: .5, intended: { angles: { x: 0, y: 0 }, volts: { x: 0, y: 0 }, center: { x: .1, y: .2 } } };
    const ring = targets.find(t => t.program.kind !== "object")!;
    for (const visit of lease.lists[0]) lease.emit({ ...record(visit.id!, ["L", "R"]), left: small, right: small } as unknown as ExposureRecord);
    const asked = session.mirrorPaths((_, angles) => angles).L.find(p => p.id === ring.id)!.asked!;
    expect(asked[0].x + asked[Math.floor(asked.length / 2)].x).toBeCloseTo(.2);
    expect(Math.hypot(asked[0].x - .1, asked[0].y - .2)).toBeCloseTo((ring.program as { profile: { scan_amp: number } }).profile.scan_amp * Math.PI / 180);
    session.update(targets.map(t => ({ ...t, enabled: t.id !== "B" })));
    await toured();
    expect(drawn()).toEqual(["A"]);
    session.update(targets.filter(t => t.id !== "A"));
    await toured();
    expect(drawn()).toEqual(["B"]);
    await session.stop();
  });

  it("sets each fovea camera's readout once per tour and leaves settle to the planner", async () => {
    const lease = fakeLease();
    const session = new RollingSession(rig(lease).deps);
    await session.start(rigTargets());
    expect(lease.readout).toEqual([{ L: 1000, R: 1000 }]);
    expect(lease.lists[0].every(v => v.settleUs === undefined)).toBe(true);
    await session.stop();
  });

  it("counts deadline skips and marks a target starved after five rounds in a row", async () => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    const session = new RollingSession(deps);
    await session.start(rigTargets());
    const ring = lease.lists[0][1];
    for (let i = 0; i < 4; i++) lease.emit(record(ring.id!, ["L"], "Skipped"));
    expect(last().skipped).toBe(4);
    expect(last().faults.B).toBeUndefined();
    lease.emit(record(ring.id!, ["L"], "Skipped"));
    expect(last().faults.B?.fault).toBe("Starved");
    expect(last().exposures.at(-1)).toMatchObject({ id: "B" });
    lease.emit(record(ring.id!, ["L"]));
    expect(last().faults.B).toBeUndefined();
    await session.stop();
  });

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
    await toured();
    expect(lease.lists.at(-1)!.map(v => v.cameras)).toEqual([["L", "R"], ["R"]]);
    expect(rosters.at(-1)!.targets.find(t => t.id === "B")!.enabled).toBe(false);

    lease.emit(record(lease.lists.at(-1)![0].id!, ["L", "R"]));
    expect(visitNamed).toHaveBeenLastCalledWith(lease.lists.at(-1)![1].id, "C");
    expect(visitNamed).toHaveBeenCalledWith(lease.lists.at(-1)![0].id, "A");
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
    const moved = rigTargets().map(t => t.id === "C" ? { ...t, location: { kind: "fixed" as const, angle: { x: 0.02, y: 0 } } } : t);
    session.update(moved);
    await toured();
    expect(lease.lists.at(-1)).toBe(running);
    expect(lease.halts).toBe(0);
    expect(lease.lists).toHaveLength(1);
    expect(Object.keys(last().faults)).toEqual(["C"]);
    expect(last().faults.C.flyingPrevious).toBe(true);
    expect(targetFaultTitle(last().faults.C)).toBe("Refused · Unreachable · flying the last applied");
    expect(last().phase).toBe("running");

    lease.refuse = null;
    session.update(rigTargets());
    await toured();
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

  it("feeds each tracked target natively and never calls setTrack per tracker result", async () => {
    const lease = fakeLease();
    const feeds: { key: string; maxGapUs: number; source: object; params: TrackFeedParams[]; released: boolean }[] = [];
    const armed: string[] = [];
    const wide: NonNullable<LiveRig["wide"]> = {
      size: { width: 640, height: 480 },
      arm: key => { armed.push(key); },
      disarm: key => { lease.events.push(`disarm ${key}`); },
      feed: (key, maxGapUs) => {
        const feed = { key, maxGapUs, source: { key }, params: [] as TrackFeedParams[], released: false };
        feeds.push(feed);
        return {
          source: feed.source as never,
          set: params => { feed.params.push(params); },
          release: () => {
            feed.released = true;
            lease.events.push(`release ${key}`);
          },
        };
      },
      toAngle: p => ({ x: (p.x - 320) * 1e-4, y: (p.y - 240) * 1e-4 }),
    };
    const { deps } = rig(lease, wide);
    const moving: TargetDefinition = {
      id: "M", label: "Moving", enabled: true, eyes: "L", distanceMm: 800,
      location: { kind: "track", roi: { x: 300, y: 220, width: 40, height: 40 }, aimOffset: { x: 0.002, y: 0 },
        maxAgeUs: MAX_TRACK_AGE_US, maxSpeedRadS: 0.5 },
      program: { kind: "object", exposureUs: 2_000 },
    };
    const session = new RollingSession(deps);
    expect(await session.start([moving])).toEqual({ ok: true });
    expect(feeds).toHaveLength(1);
    expect(armed).toEqual([feeds[0].key]);
    expect(feeds[0].maxGapUs).toBe(MAX_TRACK_AGE_US);
    const [trackId] = lease.attached.keys();
    expect(lease.attached.get(trackId)).toBe(feeds[0].source);
    expect(feeds[0].params.at(-1)).toEqual({
      live: false, offset: { x: 0.002, y: 0 }, distanceMm: 800, maxAgeUs: MAX_TRACK_AGE_US, maxSpeedRadS: 0.5,
    });

    const batch = (atNs: bigint, x: number): MultiTrackResult => ({
      deviceTimestamp: atNs,
      targets: [{ id: armed.at(-1)!, ok: true, kernel: "kcf", bbox: { x, y: 220, width: 40, height: 40 } }],
    }) as unknown as MultiTrackResult;
    for (let k = 0; k < 20; k++) session.onTrackBatch(batch(1_000_000_000n + BigInt(k) * 10_000_000n, 300 + k), null);
    await toured();
    expect(lease.tracks).toEqual([]);
    expect(feeds[0].params.at(-1)!.live).toBe(true);
    expect(feeds[0].params.length).toBeLessThan(5);
    expect(lease.lists.at(-1)!.some(v => "track" in v.target && v.target.track === trackId)).toBe(true);

    session.onTrackBatch(batch(1_300_000_000n, 330), "Wide camera clock uncalibrated");
    expect(feeds[0].params.at(-1)!.live).toBe(false);

    const shifted = { ...moving, location: { ...moving.location, aimOffset: { x: -0.003, y: 0.001 } } };
    expect(session.update([shifted]).ok).toBe(true);
    await toured();
    expect(feeds).toHaveLength(1);
    expect(feeds[0].params.at(-1)!.offset).toEqual({ x: -0.003, y: 0.001 });

    const slower = { ...shifted, location: { ...shifted.location, maxSpeedRadS: 0.2 } };
    expect(session.update([slower]).ok).toBe(true);
    await toured();
    expect(feeds).toHaveLength(1);
    expect(feeds[0].params.at(-1)!.maxSpeedRadS).toBe(0.2);

    expect(session.reseed("M").ok).toBe(true);
    await toured();
    expect(feeds).toHaveLength(2);
    expect(feeds[0].released).toBe(true);
    expect(lease.attached.has(trackId)).toBe(false);
    const [reseeded] = lease.attached.keys();
    expect(reseeded).not.toBe(trackId);
    expect(lease.attached.get(reseeded)).toBe(feeds[1].source);

    lease.events.length = 0;
    await session.stop();
    expect(lease.tracks).toEqual([]);
    expect(feeds[1].released).toBe(true);
    expect(lease.attached.size).toBe(0);
    expect(lease.events).toEqual([`drop ${reseeded}`, `release ${feeds[1].key}`, `disarm ${feeds[1].key}`, "release"]);
  });

  it("keeps a lost track's visit in the tour: no new list on loss or return, no halt", async () => {
    const lease = fakeLease();
    const { wide, armed } = wideSource(lease);
    const { deps, last } = rig(lease, wide);
    const session = new RollingSession(deps);
    expect(await session.start([trackedRing()])).toEqual({ ok: true });
    expect(lease.lists).toHaveLength(0);
    for (let k = 0; k < 10; k++) session.onTrackBatch(trackBatch(armed.at(-1)!, k), null);
    await toured();
    expect(lease.lists).toHaveLength(1);
    const [visit] = lease.lists[0];

    const lost = (k: number) => ({ deviceTimestamp: 1_000_000_000n + BigInt(k) * 10_000_000n,
      targets: [{ id: armed.at(-1)!, ok: false, kernel: "kcf", bbox: null }] }) as unknown as MultiTrackResult;
    for (let k = 10; k < 30; k++) session.onTrackBatch(lost(k), null);
    await toured();
    expect(lease.lists).toHaveLength(1);
    expect(lease.halts).toBe(0);

    const other = { ...rigTargets()[0], id: "F" };
    expect(session.update([trackedRing(), other]).ok).toBe(true);
    await toured();
    expect(lease.lists.at(-1)!.some(v => "track" in v.target && "track" in visit.target && v.target.track === visit.target.track))
      .toBe(true);
    const tracked = lease.lists.at(-1)!.find(v => "track" in v.target)!;
    const flown = (ageUs: number) => ({ ...record(tracked.id!, ["L"]),
      left: { track: { direction: { x: 0, y: 0 }, ageUs, shiftRad: null }, mirror: [], segments: [] } }) as unknown as ExposureRecord;
    lease.emit(flown(2_000_000));
    expect(last().exposures.at(-1)).toMatchObject({ id: "M", trackLost: true });
    lease.emit(flown(5_000));
    expect(last().exposures.at(-1)!.trackLost).toBeUndefined();
    const lists = lease.lists.length;
    for (let k = 30; k < 40; k++) session.onTrackBatch(trackBatch(armed.at(-1)!, k), null);
    await toured();
    expect(lease.lists).toHaveLength(lists);
    expect(lease.halts).toBe(0);
    await session.stop();
  });

  it("holds a refused tracked scan until the request changes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const lease = fakeLease();
      const { wide, armed } = wideSource(lease);
      const { deps, last } = rig(lease, wide);
      const probe = { profile: "baseline" as "baseline" | "lifted" };
      deps.probe = () => ({ ...probe, lanes: [], underruns: 0, lateRetries: 0, replans: 0, restarts: 0,
        planning: { maxUs: 0, leadUs: 0 } }) as never;
      const ring = trackedRing();
      const session = new RollingSession(deps);
      expect(await session.start([ring])).toEqual({ ok: true });
      expect(lease.attempts).toBe(0);

      lease.refuse = "Shape";
      for (let k = 0; k < 40; k++) session.onTrackBatch(trackBatch(armed.at(-1)!, k), null);
      await toured();
      expect(lease.attempts).toBe(1);
      expect(last().faults.M).toMatchObject({ fault: "Shape" });
      expect(last().faults.M.flyingPrevious).toBeUndefined();
      expect(targetFaultTitle(last().faults.M))
        .toBe("Refused · Shape · no drawable shape · not in the tour");
      expect(last().phase).toBe("running");

      vi.advanceTimersByTime(3_000);
      expect(lease.attempts).toBe(1);

      const faster = { ...ring, program: { ...ring.program, profile: { ...ring.program.profile, scan_hz: 40 } } } as TargetDefinition;
      expect(session.update([faster]).ok).toBe(true);
      await toured();
      expect(lease.attempts).toBe(2);
      for (let k = 40; k < 60; k++) session.onTrackBatch(trackBatch(armed.at(-1)!, k), null);
      await toured();
      expect(lease.attempts).toBe(2);

      probe.profile = "lifted";
      vi.advanceTimersByTime(1_000);
      expect(lease.attempts).toBe(2);
      await session.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a tour the planner stopped for its lead and flies it again only on Stop, then Start", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const lease = fakeLease();
      const { deps, last } = rig(lease);
      const probe = { profile: "baseline" as "baseline" | "lifted" };
      deps.probe = () => ({ ...probe, lanes: [], underruns: 0, lateRetries: 0, replans: 0, restarts: 0,
        planning: { maxUs: 0, leadUs: 0 } }) as never;
      let aim = () => {};
      deps.acquireMotion = async recalibrated => {
        aim = recalibrated;
        return { lease: lease as never, release: () => lease.release() };
      };
      const session = new RollingSession(deps);
      await session.start(rigTargets());
      lease.emit(record(lease.lists[0][0].id!, ["L", "R"]));
      lease.fault({ source: "planner", kind: "lead", detail: "planning outlasts the lead and reserve" } as LeaseFault);
      expect(last().fault).toBe("lead");
      expect(tourFaultTitle(last().fault!)).toBe("Tour stopped · planning can't keep up · Stop, then Start");

      expect(session.observeFixedStripAxis({ id: "C", revision: last().revisions.C, angleDeg: 45 }).ok).toBe(true);
      await toured();
      expect(session.steer({ id: "A", revision: last().revisions.A, angle: { x: 0.01, y: 0 } }).ok).toBe(true);
      await toured();
      const edited = rigTargets().map(t => t.id === "C" ? { ...t, location: { kind: "fixed" as const, angle: { x: 0.02, y: 0 } } } : t);
      expect(session.update(edited).ok).toBe(true);
      await toured();
      aim();
      probe.profile = "lifted";
      vi.advanceTimersByTime(3_000);
      expect(lease.attempts).toBe(1);
      expect(lease.halts).toBe(0);
      expect(last().fault).toBe("lead");

      await session.stop();
      expect(await session.start(rigTargets())).toEqual({ ok: true });
      expect(last().fault).toBeNull();
      expect(lease.attempts).toBe(2);
      await session.stop();
    } finally {
      vi.useRealTimers();
    }
  });


  it("a start whose mirrors were halted before its tour, and the output on again, flies none", async () => {
    const lease = Object.assign(fakeLease(), { halted: true });
    const { deps, last } = rig(lease);
    deps.haltBlock = () => null;
    const session = new RollingSession(deps);
    expect((await session.start(rigTargets())).ok).toBe(false);
    await vi.waitFor(() => expect(last()).toMatchObject({ phase: "idle", error: null, fault: "waiting" }));
    expect(lease.attempts).toBe(0);
  });

  it.each([
    ["halted", "The mirror output is switched off.", "halted", "Waiting since the output went off"],
    ["closed", "The controller disconnected.", "noController", "Waiting since the controller disconnected"],
  ])("ends the tour when the drivers go off (%s), and only a Start with them ready flies again", async (kind, block, shown, waiting) => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    let off = false;
    deps.haltBlock = () => off ? block : null;
    let aim = () => {};
    deps.acquireMotion = async recalibrated => {
      aim = recalibrated;
      return { lease: lease as never, release: () => lease.release() };
    };
    const session = new RollingSession(deps);
    await session.start(rigTargets());
    expect(session.steer({ id: "A", revision: last().revisions.A, angle: { x: 0.01, y: 0 } }).ok).toBe(true);
    await toured();
    const sent = lease.attempts;
    off = true;
    lease.fault({ source: "actuation", kind, detail: "off" } as LeaseFault);
    await vi.waitFor(() => expect(last().phase).toBe("idle"));
    expect(lease.released).toBe(true);
    expect(last()).toMatchObject({ available: true, error: null, fault: shown });
    expect(await session.start(rigTargets())).toMatchObject({ ok: false, reason: block });
    expect(last()).toMatchObject({ phase: "idle", fault: shown });

    off = false;
    aim();
    expect(session.update(rigTargets()).ok).toBe(false);
    expect(session.steer({ id: "A", revision: last().revisions.A, angle: { x: 0.02, y: 0 } }).ok).toBe(false);
    session.retune();
    await new Promise(resolve => realTimeout(resolve, 700));
    expect(lease.attempts).toBe(sent);
    expect(last().fault).toBe("waiting");
    expect(tourFaultTitle(last().fault!, last().faultDetail)).toBe(`${waiting} · Start tour`);

    expect(await session.start(rigTargets())).toEqual({ ok: true });
    expect(last().fault).toBeNull();
    expect(lease.attempts).toBe(sent + 1);
    await new Promise(resolve => realTimeout(resolve, 300));
    expect(last().fault).toBeNull();
    await session.stop();
  });

  it("ends the tour when the planner stops by itself, and only a Start flies again", async () => {
    const lease = fakeLease(), { deps, last } = rig(lease), session = new RollingSession(deps);
    await session.start(rigTargets());
    await toured();
    const sent = lease.attempts;
    lease.fault({ source: "planner", kind: "hostStale", lane: null, detail: "host unresponsive" } as LeaseFault);
    await vi.waitFor(() => expect(last()).toMatchObject({ phase: "idle", fault: "stalled" }));
    expect(tourFaultTitle(last().fault!, last().faultDetail)).toBe("Stopped: the app stalled. Steer to resume. · Start tour");
    expect(session.update(rigTargets()).ok).toBe(false);
    expect(lease.attempts).toBe(sent);
    expect(await session.start(rigTargets())).toEqual({ ok: true });
    expect([last().fault, lease.attempts]).toEqual([null, sent + 1]);
    await session.stop();
  });

  it("refuses a first start without a controller and lets the next one fly", async () => {
    const { deps, last } = rig(fakeLease());
    let gone = true;
    deps.haltBlock = () => gone ? "The controller disconnected." : null;
    const session = new RollingSession(deps);
    expect(await session.start(rigTargets())).toMatchObject({ ok: false, reason: "The controller disconnected." });
    expect(last()).toMatchObject({ phase: "idle", available: true, fault: null });
    gone = false;
    expect(await session.start(rigTargets())).toEqual({ ok: true });
    await session.stop();
  });

  it("names a stream fault by its kind, not as a refusal", () => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    const session = new RollingSession(deps);
    return session.start(rigTargets()).then(async () => {
      lease.fault({ source: "controller", kind: "underrun", detail: "", index: null } as never);
      expect(last().fault).toBe("underrun");
      expect(tourFaultTitle(last().fault!)).toBe("Underrun · the mirror ran out of planned path");
      expect(tourFaultTitle("Range")).toBe("Refused · Range · beyond the mirror range");
      expect(tourFaultTitle("guardClamped", "L eye · 3 ticks clamped · worst 0.250 V past the envelope")).toBe(
        "Guard clamped · the controller clamped the mirror command into its safe envelope · L eye · 3 ticks clamped · worst 0.250 V past the envelope");
      await session.stop();
    });
  });
  it("flies the other targets when the planner refuses one, and keeps the refused one's last applied visit", async () => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    const session = new RollingSession(deps);
    await session.start(rigTargets());
    const running = lease.lists[0];
    lease.emit(record(running[0].id!, ["L", "R"]));

    lease.refuseVisit = v => v.shape?.kind === "raster" && v.shape.ampXRad > 0.003;
    const edited = rigTargets().map(t => t.program.kind === "strip" ? { ...t, program: { ...t.program, profile: { ...t.program.profile, scan_amp: 0.3 } } }
      : t.id === "A" ? { ...t, program: { kind: "object" as const, exposureUs: 3_000 } } : t);
    expect(session.update(edited).ok).toBe(true);
    await toured();
    const flying = lease.lists.at(-1)!;
    expect(flying).not.toBe(running);
    expect(flying.map(v => v.cameras)).toEqual([["L", "R"], ["L"], ["R"]]);
    expect(flying[0].pulseUs).toBe(3_000);
    expect(flying[2]).toBe(running[2]);
    expect(lease.halts).toBe(0);
    expect(Object.keys(last().faults)).toEqual(["C"]);
    expect(targetFaultTitle(last().faults.C)).toBe("Refused · Shape · no drawable shape · flying the last applied");

    lease.emit(record(flying[0].id!, ["L", "R"]));
    expect(Object.keys(last().faults)).toEqual(["C"]);
    lease.emit(record(flying[2].id!, ["R"]));
    lease.emit(record(flying[2].id!, ["R"]));
    expect(last().exposures.filter(e => e.id === "C").map(e => e.revision)).toEqual([1, 1]);
    expect(last().revisions.C).toBe(2);
    const attempts = lease.attempts;
    session.observeFixedStripAxis({ id: "C", revision: last().revisions.C, angleDeg: 30 });
    await toured();
    expect(lease.attempts).toBe(attempts);
    await session.stop();
  });

  it("starts the tour without a target the planner refuses from rest", async () => {
    const lease = fakeLease();
    lease.refuseVisit = v => v.shape?.kind === "raster";
    const { deps, last } = rig(lease);
    expect(await new RollingSession(deps).start(rigTargets())).toEqual({ ok: true });
    expect(lease.lists.at(-1)!.map(v => v.cameras)).toEqual([["L", "R"], ["L"]]);
    expect(targetFaultTitle(last().faults.C)).toBe("Refused · Shape · no drawable shape · not in the tour");
    expect(last().phase).toBe("running");
  });

  it("puts a target the planner drops after the call back on its last applied visit", async () => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    const session = new RollingSession(deps);
    await session.start(rigTargets());
    const running = lease.lists[0];
    lease.emit(record(running[0].id!, ["L", "R"]));
    const edited = rigTargets().map(t => t.id === "B" ? { ...t, location: { kind: "fixed" as const, angle: { x: 0.001, y: 0 } } } : t);
    session.update(edited);
    await toured();
    const dropped = lease.lists.at(-1)!;
    lease.fault({ source: "planner", kind: "plan", detail: "Slew", index: 1 } as LeaseFault);
    await toured();
    const flying = lease.lists.at(-1)!;
    expect(flying[1]).toBe(running[1]);
    expect(flying[0].id).toBeGreaterThan(dropped[0].id!);
    expect(Object.keys(last().faults)).toEqual(["B"]);
    expect(last().faults.B).toMatchObject({ fault: "Slew", flyingPrevious: true });
    await session.stop();
  });

  it("names a refusal of the controller by its reason", async () => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    const session = new RollingSession(deps);
    await session.start(rigTargets());
    lease.fault({ source: "controller", kind: "refused", detail: "Slew: check" } as LeaseFault);
    expect(last().fault).toBe("Slew: check");
    await session.stop();
  });

  it("holds a drag that reaches a refused place where the drag had got to", async () => {
    const lease = fakeLease();
    const session = new RollingSession(rig(lease).deps);
    await session.start(rigTargets());
    lease.emit(record(lease.lists[0][0].id!, ["L", "R"]));
    lease.refuseVisit = v => "angles" in v.target! && (v.target.angles as { x: number }).x > 0.05;
    const drag = async (x: number) => {
      session.update(rigTargets().map(t => t.id === "B" ? { ...t, location: { kind: "fixed" as const, angle: { x, y: 0 } } } : t));
      await toured();
    };
    // Every list flies three edits after it was sent.
    for (let k = 1; k <= 100; k++) {
      await drag(k * 1e-4);
      if (k > 3) lease.emit(record(lease.lists[k - 3][0].id!, ["L", "R"]));
    }
    lease.emit(record(lease.lists[98][0].id!, ["L", "R"]));
    session.update(rigTargets().map(t => t.id === "B" ? { ...t, location: { kind: "fixed" as const, angle: { x: 0.06, y: 0 } } }
      : t.id === "A" ? { ...t, program: { kind: "object" as const, exposureUs: 3_000 } } : t));
    await toured();
    const held = lease.lists.at(-1)!.map(v => (v.target as { angles: { x: number } }).angles.x);
    expect(held).toContain(98e-4);
    expect(held).toHaveLength(3);
    await session.stop();
  });

  it("flies nothing when the call that started it is cancelled while the tour is prepared", async () => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    const search = Promise.withResolvers<boolean>();
    lease.prepareVisits = () => search.promise;
    const call = new AbortController();
    const started = new RollingSession(deps).start(rigTargets(), call.signal);
    await toured();
    call.abort();
    search.resolve(true);
    expect((await started).ok).toBe(false);
    expect(lease.lists).toHaveLength(0);
    expect(lease.released).toBe(true);
    expect(last()).toMatchObject({ phase: "idle", error: null });
  });

  it("keeps a tracked target's planner track when its program changes, so its last visit flies on", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const lease = fakeLease();
      const { wide, armed } = wideSource(lease);
      const { deps, last } = rig(lease, wide);
      const ring = trackedRing();
      const session = new RollingSession(deps);
      await session.start([ring]);
      for (let k = 0; k < 10; k++) session.onTrackBatch(trackBatch(armed.at(-1)!, k), null);
      await toured();
      const flying = lease.lists.at(-1)!;
      expect(flying[0].target).toEqual({ track: expect.any(Number) });
      lease.emit(record(flying[0].id!, ["L"]));

      lease.events.length = 0;
      lease.refuseVisit = v => v.shape?.kind === "raster";
      const strip: TargetDefinition = { ...ring, program: rigTargets()[2].program };
      expect(session.update([strip])).toEqual({ ok: true });
      await toured();
      expect(lease.events.filter(e => e.startsWith("drop"))).toEqual([]);
      expect(armed).toHaveLength(2);
      expect(lease.lists.at(-1)).toBe(flying);
      expect(lease.halts).toBe(0);
      expect(targetFaultTitle(last().faults.M)).toBe("Refused · Shape · no drawable shape · flying the last applied");
      await session.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the longest planning pass of the tour, not the probe's last maximum", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const lease = fakeLease();
      const { deps, last } = rig(lease);
      const planning = { maxUs: 0, prepareMaxUs: 0, trialMaxUs: 4_000, leadUs: 5_000 };
      deps.probe = () => ({ profile: "lifted", lanes: [], underruns: 0, lateRetries: 0, replans: 0, restarts: 0,
        planning: { ...planning } }) as never;
      const session = new RollingSession(deps);
      await session.start(rigTargets());
      expect(last().motion?.planningMaxUs).toBe(4_000);
      planning.trialMaxUs = 0;
      vi.advanceTimersByTime(1_000);
      expect(last().motion?.planningMaxUs).toBe(4_000);
      await session.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a plan fault the tour flew on through and names it until Stop", async () => {
    const lease = fakeLease();
    const { deps, last } = rig(lease);
    deps.probe = () => ({ profile: "baseline", lanes: [], underruns: 0, lateRetries: 0, replans: 0, restarts: 0,
      planning: { maxUs: 0, prepareMaxUs: 0, trialMaxUs: 0, leadUs: 0 } }) as never;
    const session = new RollingSession(deps);
    await session.start(rigTargets());
    const id = lease.lists[0][0].id!;
    lease.emit(record(id, ["L", "R"]));
    const sent = lease.lists.length;

    lease.fault({ source: "planner", kind: "plan", detail: "Accel", index: null } as LeaseFault);
    await toured();
    expect(last().fault).toBe("Accel");
    expect(last().motion?.faults).toEqual({ Accel: 1 });
    expect(lease.lists.length).toBe(sent);

    lease.emit(record(id, ["L", "R"], "Timeout"));
    expect(last().fault).toBe("Accel");
    lease.emit(record(id, ["L", "R"]));
    expect(last().fault).toBe("Accel");
    expect(last().motion?.faults).toEqual({ Accel: 1 });

    lease.fault({ source: "planner", kind: "plan", detail: "Accel", index: null } as LeaseFault);
    await toured();
    expect(last().motion?.faults).toEqual({ Accel: 2 });
    await session.stop();
    await session.start(rigTargets());
    expect(last().fault).toBeNull();
    expect(last().motion?.faults).toEqual({});
    await session.stop();
  });

  it("counts underruns and restarts from the tour's start", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const lease = fakeLease();
      const { deps, last } = rig(lease);
      const counters = { underruns: 3, lateRetries: 1, replans: 4, restarts: 2 };
      deps.probe = () => ({ profile: "lifted", lanes: [], ...counters,
        planning: { maxUs: 0, prepareMaxUs: 0, trialMaxUs: 0, leadUs: 5_000 } }) as never;
      const session = new RollingSession(deps);
      await session.start(rigTargets());
      expect(last().motion).toMatchObject({ underruns: 0, lateRetries: 0, replans: 0, restarts: 0 });
      vi.mocked(report).mockClear();
      counters.underruns = 5;
      counters.restarts = 3;
      vi.advanceTimersByTime(1_000);
      expect(last().motion).toMatchObject({ underruns: 2, restarts: 1 });
      expect(vi.mocked(report).mock.calls).toEqual([
        ["multi-fovea", "Motion fault: underrun ×2", "warning"],
        ["multi-fovea", "Motion fault: restart", "warning"],
      ]);
      lease.fault({ source: "controller", kind: "underrun", lane: "L", detail: "", index: null } as never);
      lease.fault({ source: "controller", kind: "lateSplice", lane: "L", detail: "", index: null } as never);
      lease.fault({ source: "controller", kind: "lateSplice", lane: "L", detail: "", index: null } as never);
      counters.underruns = 6;
      vi.advanceTimersByTime(1_000);
      expect(vi.mocked(report).mock.calls.slice(2)).toEqual([["multi-fovea", "Motion fault: lateSplice", "warning"]]);
      expect(last().motion?.faults).toEqual({ underrun: 1, lateSplice: 2 });
      await session.stop();
      await session.start(rigTargets());
      expect(last().motion).toMatchObject({ underruns: 0, restarts: 0 });
      await session.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

function trackedRing(): TargetDefinition {
  const ring = rigTargets()[1];
  return { ...ring, id: "M", label: "Moving ring",
    location: { kind: "track", roi: { x: 300, y: 220, width: 40, height: 40 }, aimOffset: { x: 0, y: 0 },
      maxAgeUs: MAX_TRACK_AGE_US, maxSpeedRadS: 0.5 } };
}

function trackBatch(key: string, k: number): MultiTrackResult {
  return { deviceTimestamp: 1_000_000_000n + BigInt(k) * 10_000_000n,
    targets: [{ id: key, ok: true, kernel: "kcf", bbox: { x: 300 + k, y: 220, width: 40, height: 40 } }] } as unknown as MultiTrackResult;
}

function wideSource(lease: ReturnType<typeof fakeLease>) {
  const armed: string[] = [];
  const wide: NonNullable<LiveRig["wide"]> = {
    size: { width: 640, height: 480 },
    arm: key => { armed.push(key); },
    disarm: key => { lease.events.push(`disarm ${key}`); },
    feed: key => ({ source: { key } as never, set: () => {}, release: () => {} }),
    toAngle: p => ({ x: (p.x - 320) * 1e-4, y: (p.y - 240) * 1e-4 }),
  };
  return { wide, armed };
}
