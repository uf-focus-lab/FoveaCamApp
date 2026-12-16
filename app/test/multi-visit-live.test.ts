// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { beforeEach, expect, it, vi } from "vitest";
import { report } from "@orchestrator/diagnostics";
import type { Controller } from "@orchestrator/controller";
import { controllerNode, resetControllerNodeForTest } from "@orchestrator/controller-node";
import type { CameraLease } from "@orchestrator/registry";
import { probeVisits, type VisitEvent } from "@orchestrator/visit-controller";
import { autoScanAmplitude } from "@modules/multi-fovea/auto-selector";
import { idleRolling } from "@modules/multi-fovea/contract";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { RollingSession } from "@modules/multi-fovea/planner/live";
import { VisitLoop } from "@modules/multi-fovea/planner/loop";
import { DEFAULT_TOUR_ORDER_METRICS, type TourOrderMetric } from "@modules/multi-fovea/planner/order";
import { armVisitCamera, primeVisitCameras, rearmVisitCameras, restoreVisitCamera, snapshotVisitCamera } from "@modules/multi-fovea/planner/rig-cameras";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { runVisitPasses } from "@modules/multi-fovea/planner/rolling";
import { demoRig, demoTargets } from "@modules/multi-fovea/planner/simulation";
import type { WideSource } from "@modules/multi-fovea/planner/tracking";
import type { MultiKcfTracker, MultiTrackResult } from "core/Tracker";

vi.mock("@orchestrator/diagnostics", async importOriginal => ({
  ...await importOriginal<typeof import("@orchestrator/diagnostics")>(), report: vi.fn(),
}));
vi.mock("@orchestrator/visit-controller", () => ({ probeVisits: vi.fn() }));
vi.mock("@modules/multi-fovea/planner/rig-cameras", () => ({
  primeVisitCameras: vi.fn(), armVisitCamera: vi.fn(), rearmVisitCameras: vi.fn(), snapshotVisitCamera: vi.fn(), restoreVisitCamera: vi.fn(),
}));
vi.mock("@modules/multi-fovea/planner/rolling", () => ({ runVisitPasses: vi.fn() }));

beforeEach(() => {
  resetControllerNodeForTest();
  vi.resetAllMocks();
  vi.mocked(probeVisits).mockResolvedValue({
    closed: true, run: 1, pose: Array(8).fill(32768), maxMarkers: 8, maxDurationUs: 1e6, maxSamples: 2048,
  } as Awaited<ReturnType<typeof probeVisits>>);
  vi.mocked(armVisitCamera).mockResolvedValue({
    budget: { ...demoRig().cameras.L, overlap: false, guardUs: 2_000, readoutUs: 12_000 },
  } as Awaited<ReturnType<typeof armVisitCamera>>);
  vi.mocked(runVisitPasses).mockImplementation(async ({ roster, signal, onStarted }) => {
    onStarted!({ pass: 1, target: roster.get("A")!, schedule: { directHandoff: false } } as Parameters<NonNullable<typeof onStarted>>[0], 0);
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
  });
});

function setup(wide?: WideSource, exposureOffsetUs?: () => number | null,
               dynamics?: ConstructorParameters<typeof RollingSession>[0]["dynamics"]) {
  const controller = {
    connected: true,
    serialNumber: undefined as string | undefined,
    visitTransport: () => ({ dv: 90 }),
    visitSettings: async () => ({ firmware: { major: 3, minor: 0, patch: 0 }, bias: 90, dv: 90, lpf: 120 }),
    streamSnapshot: () => [],
    readTimestamp: async () => process.hrtime.bigint() / 1_000n,
    clockCalibrated: true, clockOffsetNs: 0n, setClockOffsetNs() {},
    enabled: false, setLPF: vi.fn(), actuate: vi.fn(),
    enable: vi.fn(async () => { controller.enabled = true; }),
    disable: vi.fn(async () => { controller.enabled = false; }),
  };
  controllerNode().bindController(controller as unknown as Controller);
  const lease = (serial: string) => ({
    camera: { serial, clockCalibration: { jitterNs: 20_000n } },
    reconfigure: async (fn: () => void) => fn(),
  } as unknown as CameraLease);
  let status = idleRolling();
  const busy = vi.fn<() => string | null>(() => null);
  const acquirePreviews = vi.fn(async () => {});
  const releasePreviews = vi.fn();
  const finishRecording = vi.fn(async () => {});
  const session = new RollingSession({
    controller: () => controller as unknown as Controller,
    leases: { L: lease("L"), R: lease("R") },
    A2V: demoRig().motion.A2V, baselineMm: 200,
    dynamics, wide, exposureOffsetUs, busy, acquirePreviews, releasePreviews, finishRecording,
    recording: metadata => new VisitJournal({ source: "rolling", metadata }),
    publish: update => { status = update; },
  });
  return { session, controller, busy, acquirePreviews, releasePreviews, finishRecording, status: () => status };
}

it("rejects unavailable starts before changing camera settings", async () => {
  const { session, controller, busy, acquirePreviews } = setup();
  busy.mockReturnValueOnce("recording in progress");
  expect(await session.start(rigTargets())).toEqual({ ok: false, reason: "recording in progress" });
  controller.connected = false;
  expect((await session.start(rigTargets())).ok).toBe(false);
  expect(probeVisits).not.toHaveBeenCalled();
  controller.connected = true;
  vi.mocked(probeVisits).mockRejectedValueOnce(new Error("unsupported visit protocol"));
  expect(await session.start(rigTargets())).toEqual({ ok: false, reason: "Error: unsupported visit protocol" });
  expect(acquirePreviews).not.toHaveBeenCalled();
  expect(armVisitCamera).not.toHaveBeenCalled();
});

it("uses one offset across the live rig and rejects edits that exceed the track age budget", async () => {
  const { session, controller, status } = setup({
    size: { width: 1440, height: 1080 }, arm: vi.fn(), disarm: vi.fn(), toAngle: () => ({ x: 0.01, y: 0 }),
  }, () => 1_250);
  controller.serialNumber = "19160280";
  for (const serial of ["24044020", "24155467"])
    vi.mocked(armVisitCamera).mockResolvedValueOnce({ budget: demoRig().cameras.L, serial } as Awaited<ReturnType<typeof armVisitCamera>>);
  const [object, ring] = rigTargets();
  const { location } = demoTargets()[0];
  if (location.kind !== "track") throw new Error("Expected a moving object");
  object.location = { ...location, maxAgeUs: 60_000 };
  expect(await session.start([object, ring])).toEqual({ ok: true });
  expect(status()).toMatchObject({ triggerDelayUs: 1_250, calibratedTriggerDelayUs: 5_350, kinetics: { ringLeadUs: 3_000 } });
  const { rig } = vi.mocked(runVisitPasses).mock.calls[0][0];
  expect(rig.motion.maxSlewVoltsPerMs).toBe(8);
  expect(rig.triggerDelayUs).toBe(1_250);
  expect(rig.responseDelayUs).toBe(5_350);
  expect(session.setExposureOffset(null)).toEqual({ ok: true });
  expect(rig.triggerDelayUs).toBe(5_350);
  expect(rig.responseDelayUs).toBe(5_350);
  expect(status().triggerDelayUs).toBe(5_350);
  expect(session.setExposureOffset(20_000)).toMatchObject({ ok: false, reason: expect.stringMatching(/track age/) });
  expect(session.setExposureOffset(20_001).ok).toBe(false);
  expect(rig.triggerDelayUs).toBe(5_350);
  expect(rig.responseDelayUs).toBe(5_350);
  expect(session.setExposureOffset(-1_000)).toEqual({ ok: true });
  expect(rig.triggerDelayUs).toBe(-1_000);
  expect(status().kinetics).toEqual({ ringLeadUs: 3_000 });
  expect(await session.stop()).toEqual({ ok: true });
});

it.each([false, true])("uses the verified camera pair for Timed rearm without narrowing live edits (%s)", async supported => {
  const { controller, session } = setup();
  controller.serialNumber = "19160280";
  const budget = { ...demoRig().cameras.L, overlap: false };
  vi.mocked(armVisitCamera)
    .mockResolvedValueOnce({ budget, serial: "24044020", timedSupported: true } as Awaited<ReturnType<typeof armVisitCamera>>)
    .mockResolvedValueOnce({ budget, serial: "24155467", timedSupported: supported } as Awaited<ReturnType<typeof armVisitCamera>>);
  const timed = { ...budget, overlap: true, timedUs: 10_000 };
  vi.mocked(rearmVisitCameras).mockResolvedValue({ L: timed, R: timed });
  const [object] = rigTargets(10_000);
  expect(await session.start([object])).toEqual({ ok: true });
  try {
    const { rig, rearmCameras } = vi.mocked(runVisitPasses).mock.calls[0][0];
    if (supported) {
      expect(await rearmCameras?.(10_000)).toEqual({ L: timed, R: timed });
      expect(rearmVisitCameras).toHaveBeenCalledExactlyOnceWith(expect.any(Object), 10_000);
    } else {
      expect(rearmCameras).toBeUndefined();
    }
    expect(rig.cameras).toEqual({ L: budget, R: budget });
    expect(session.update([{ ...object, program: { kind: "object", exposureUs: 5_000 } }])).toEqual({ ok: true });
  } finally {
    await session.stop();
  }
});

it("validates metric priorities and freezes the active order through the current pass", async () => {
  vi.mocked(runVisitPasses).mockImplementationOnce(async ({ onIdle, signal }) => {
    onIdle!();
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
  });
  const { session, status } = setup();
  expect(status().orderMetrics).toEqual(DEFAULT_TOUR_ORDER_METRICS);
  const initial: TourOrderMetric[] = ["peakAccelerationRadS2", "durationUs"];
  expect(session.setOrderMetrics(initial)).toEqual({ ok: true });
  initial.reverse();
  expect(await session.start(rigTargets())).toEqual({ ok: true });
  try {
    const { roster, rig, predictor, onStarted } = vi.mocked(runVisitPasses).mock.calls[0][0];
    const planner = new VisitLoop(roster, predictor, rig);
    function beginVisit(lagUs = 0) {
      const turn = planner.next(0);
      if (turn?.kind !== "planned") throw new Error("Expected a planned visit");
      onStarted!(turn, turn.schedule.startUs + lagUs);
      return turn;
    }
    const first = beginVisit();
    expect(status().loopHz).toBeNull();
    expect(first.orderMetrics).toEqual(["peakAccelerationRadS2", "durationUs"]);
    const next = ["angularTravelRad"] as const;
    expect(session.setOrderMetrics(next)).toEqual({ ok: true });
    expect(session.setOrderMetrics([]).ok).toBe(false);
    expect(session.setOrderMetrics(["angularTravelRad", "angularTravelRad"]).ok).toBe(false);
    expect(session.setOrderMetrics(["unknown" as TourOrderMetric]).ok).toBe(false);
    expect(status()).toMatchObject({ orderMetrics: next, activeOrderMetrics: first.orderMetrics });
    while (planner.nextPass === 1) expect(beginVisit().orderMetrics).toEqual(first.orderMetrics);
    const nextPass = beginVisit(1_000);
    expect(nextPass.orderMetrics).toEqual(next);
    expect(status().loopHz).toBe(1e6 / (nextPass.schedule.startUs + 1_000 - first.schedule.startUs));
    expect(status().activeOrderMetrics).toEqual(next);
    expect(session.setOrderMetrics(null)).toEqual({ ok: true });
    expect(status()).toMatchObject({ orderMetrics: DEFAULT_TOUR_ORDER_METRICS, activeOrderMetrics: next });
  } finally {
    expect(await session.stop()).toEqual({ ok: true });
  }
  expect(status().activeOrderMetrics).toBeUndefined();
  expect(status().loopHz).toBeNull();
});

it("times passes from their first controller start even when a queued visit has been edited", async () => {
  vi.mocked(runVisitPasses).mockImplementationOnce(async ({ onIdle, signal }) => {
    onIdle!();
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
  });
  const { session, status } = setup();
  const targets = rigTargets().slice(0, 2);
  expect(await session.start(targets)).toEqual({ ok: true });
  try {
    const { roster, rig, predictor, onStarted, onSkipped } = vi.mocked(runVisitPasses).mock.calls[0][0];
    const planner = new VisitLoop(roster, predictor, rig);
    function next() {
      const turn = planner.next(0);
      if (turn?.kind !== "planned") throw new Error("Expected a planned visit");
      return turn;
    }
    const first = next();
    onStarted!(first, first.schedule.startUs);
    const second = next();
    onStarted!(second, second.schedule.startUs);

    const queued = next();
    expect(queued.pass).toBe(2);
    expect(session.update(targets.map(t => t.id === queued.target.id ? { ...t, label: "Edited" } : t))).toEqual({ ok: true });
    const startedAt = queued.schedule.startUs + 1_000;
    onStarted!(queued, startedAt);
    const measured = 1e6 / (startedAt - first.schedule.startUs);
    expect(status()).toMatchObject({ passes: 2, targetId: null, loopHz: measured });
    const peer = next();
    onStarted!(peer, peer.schedule.startUs);
    expect(status().loopHz).toBe(measured);
    expect(session.loop.read()).toBeNull();

    const skipped = next();
    onSkipped!({ ...skipped, kind: "skipped", targetId: skipped.target.id, reason: "Missed visit queue deadline" });
    expect(status().loopHz).toBeNull();
    for (let i = 0; i < 3; i++) {
      const turn = next();
      onStarted!(turn, turn.schedule.startUs);
      expect(status().loopHz).toBeNull();
    }
    const recovered = next();
    onStarted!(recovered, recovered.schedule.startUs);
    expect(status().loopHz).toBeGreaterThan(0);
  } finally {
    await session.stop();
  }
});

it("keeps fixed auto-axis observations outside the roster and clears them on edits or steering", async () => {
  const { session } = setup();
  const targets = rigTargets();
  expect(await session.start(targets)).toEqual({ ok: true });
  try {
    const { roster, rig } = vi.mocked(runVisitPasses).mock.calls[0][0];
    const strip = roster.get(targets[2].id)!;
    const input = { id: strip.id, revision: strip.revision, angleDeg: 37 };
    const revision = roster.revision;
    expect(session.observeFixedStripAxis(input).ok).toBe(true);
    expect(roster.revision).toBe(revision);
    expect(rig.fixedStripAxis?.(strip)).toBe(37);
    expect(session.steer({ ...input, angle: { x: .015, y: 0 } }).ok).toBe(true);
    expect(rig.fixedStripAxis?.(strip)).toBeUndefined();
    expect(session.observeFixedStripAxis(input).ok).toBe(false);
    expect(session.update(targets.map(t => t.id === strip.id ? { ...t, label: "Edited strip" } : t)).ok).toBe(true);
    expect(rig.fixedStripAxis?.(roster.get(strip.id)!)).toBeUndefined();
    expect(session.observeFixedStripAxis(input).ok).toBe(false);
  } finally {
    await session.stop();
  }
});

it("hot edits the active roster atomically, drains the rolling recorder, then releases its previews", async () => {
  const { session, controller, status, acquirePreviews, releasePreviews, finishRecording } = setup();
  expect(await session.start(rigTargets())).toEqual({ ok: true });
  expect(acquirePreviews).toHaveBeenCalledBefore(primeVisitCameras);
  expect(primeVisitCameras).toHaveBeenCalledBefore(armVisitCamera);
  expect(status()).toMatchObject({ phase: "running", passes: 1, visits: 1, targetId: "A" });
  const { roster, rig } = vi.mocked(runVisitPasses).mock.calls[0][0];
  expect(rig.objectSettleUs).toBe(8_000);
  const bad = rigTargets();
  bad[1].location = { kind: "fixed", angle: { x: 0.51, y: 0 } };
  expect(session.update(bad).ok).toBe(false);
  const fast = rigTargets();
  const strip = fast[2].program;
  if (strip.kind !== "strip") throw new Error("Expected a strip");
  strip.profile.scan_hz = 201;
  expect(session.update(fast).ok).toBe(false);
  expect(roster.revision).toBe(1);
  expect(session.update(rigTargets(8_000))).toEqual({ ok: true });
  expect(roster.get("A")).toMatchObject({ revision: 2, program: { exposureUs: 8000 } });
  expect(await session.stop()).toEqual({ ok: true });
  expect(controller.disable).toHaveBeenCalledBefore(finishRecording);
  expect(restoreVisitCamera).toHaveBeenCalledTimes(2);
  expect(restoreVisitCamera).toHaveBeenCalledBefore(releasePreviews);
  expect(status().phase).toBe("idle");
});

it("keeps an empty session armed through edits and wakes the planner on shutdown", async () => {
  const edited = vi.fn();
  vi.mocked(runVisitPasses).mockImplementationOnce(async ({ onIdle, waitForEdit }) => {
    onIdle!();
    for (;;) {
      await waitForEdit!();
      edited();
    }
  });
  const { session, status, controller, finishRecording } = setup();
  expect(await session.start([])).toEqual({ ok: true });
  expect(status()).toMatchObject({ phase: "running", visits: 0, targetId: null, targets: [] });
  const [target] = rigTargets();
  expect(session.update([{ ...target, enabled: false }])).toEqual({ ok: true });
  await vi.waitFor(() => expect(edited).toHaveBeenCalledOnce());
  expect(session.update([{ ...target, program: { kind: "object", exposureUs: 0 } }]).ok).toBe(false);
  expect(status().revisions).toEqual({ A: 1 });
  expect(session.update([target])).toEqual({ ok: true });
  await vi.waitFor(() => expect(edited).toHaveBeenCalledTimes(2));
  expect(status().revisions).toEqual({ A: 2 });
  expect(session.update([])).toEqual({ ok: true });
  await vi.waitFor(() => expect(edited).toHaveBeenCalledTimes(3));
  expect(status()).toMatchObject({ phase: "running", targets: [], targetId: null });
  expect(finishRecording).not.toHaveBeenCalled();
  expect(controller.disable).not.toHaveBeenCalled();
  await session.dispose();
  expect(status()).toMatchObject({ phase: "idle", error: null });
  expect(finishRecording).toHaveBeenCalledOnce();
  expect(controller.disable).toHaveBeenCalledOnce();
});

it("reports one warning per skipped target until its visits resume", async () => {
  const { session, status } = setup();
  await session.start(rigTargets());
  const { roster, onSkipped, onStarted } = vi.mocked(runVisitPasses).mock.calls[0][0];
  const skip = { kind: "skipped", pass: 2, visit: 4, targetId: "A", reason: "Missed visit queue deadline" } as const;
  onSkipped!(skip);
  onSkipped!({ ...skip, pass: 3, visit: 7 });
  expect([...session.startedVisits]).toHaveLength(0);
  expect(status().skipped).toBe(2);
  expect(report).toHaveBeenCalledExactlyOnceWith("multi-fovea/visit", "Object · Missed visit queue deadline", "warning");
  expect(status().lastSkip).toEqual({ targetId: "A", reason: "Missed visit queue deadline" });
  onStarted!({ pass: 4, target: roster.get("A")!, schedule: { directHandoff: false } } as Parameters<NonNullable<typeof onStarted>>[0], 0);
  expect([...session.startedVisits].map(t => t.pass)).toEqual([4]);
  expect(status().lastSkip).toBeNull();
  onSkipped!({ ...skip, pass: 5, visit: 13 });
  expect(report).toHaveBeenCalledTimes(2);
  await session.stop();
});

it("disarms only the dragged tracker and rearms once on the final patch", async () => {
  const arm = vi.fn(), disarm = vi.fn();
  const { session } = setup({
    size: { width: 1440, height: 1080 }, arm, disarm, toAngle: () => ({ x: 0.01, y: 0 }),
  });
  const { location } = demoTargets()[0];
  if (location.kind !== "track") throw new Error("Expected a moving object");
  const targets = rigTargets().slice(0, 2).map(t => ({ ...t, location }));
  expect(await session.start(targets)).toEqual({ ok: true });
  const { roster, rig } = vi.mocked(runVisitPasses).mock.calls[0][0];
  const a = roster.get("A")!;
  const drag = { id: a.id, revision: a.revision, angle: { x: .01, y: 0 } };
  expect(session.steer(drag).ok).toBe(true);
  session.steer({ ...drag, angle: { x: .02, y: 0 } });
  expect(disarm).toHaveBeenCalledExactlyOnceWith(arm.mock.calls[0][0]);
  expect(arm).toHaveBeenCalledTimes(2);
  expect(rig.steering!(a)?.x).toBe(.02);
  expect(rig.steering!(roster.get("B")!)).toBeUndefined();
  const roi = { ...location.roi, x: location.roi.x + 10 };
  targets[0].location = { ...location, roi };
  expect(session.update(targets).ok).toBe(true);
  expect(arm).toHaveBeenCalledTimes(3);
  expect(arm).toHaveBeenLastCalledWith(expect.any(String), roi, "auto", false);
  expect(session.steer(drag).ok).toBe(false);
  expect(rig.steering!(a)).toBeUndefined();
  await session.stop();
});

it("publishes an accepted scan's exposure after a newer revision replaces its parameters", async () => {
  const { session, status } = setup();
  const target = { ...rigTargets()[1], id: "A" };
  expect(await session.start([target])).toEqual({ ok: true });
  try {
    const { roster, rig, predictor, onStarted, onMarker } = vi.mocked(runVisitPasses).mock.calls[0][0];
    const planner = new VisitLoop(roster, predictor, rig);
    const turn = planner.next(0);
    if (turn?.kind !== "planned" || target.program.kind !== "ring") throw new Error("Expected a planned ring");
    onStarted!(turn, turn.schedule.startUs);
    const next = structuredClone(target);
    if (next.program.kind !== "ring") throw new Error("Expected a ring");
    next.program.profile.scan_hz = 25;
    expect(session.update([next])).toEqual({ ok: true });
    expect(status()).toMatchObject({ revisions: { A: 2 }, eyeEnabledSince: { A: { L: 1 } }, exposures: [] });

    const planned = turn.schedule.markers[0];
    const triggerUs = turn.schedule.startUs + planned.tOffsetUs;
    const triggerEndUs = triggerUs + planned.pulseUs;
    const marker: VisitEvent = { kind: "marker", run: 1, visit: turn.visit, marker: 0,
      atUs: triggerEndUs, status: 0, frameId: 1, triggerUs, triggerEndUs,
      edges: { L: { riseUs: triggerUs + 10, fallUs: triggerEndUs + 10 } }, pose: [] };
    onMarker!(marker, turn);
    expect(status().exposures).toEqual([expect.objectContaining({
      id: "A", revision: 1, run: 1, visit: turn.visit, marker: 0, endUs: triggerEndUs, eyes: ["L"],
    })]);
    expect(session.update([{ ...next, eyes: "stereo" }])).toEqual({ ok: true });
    expect(status().eyeEnabledSince).toEqual({ A: { L: 1, R: 3 } });
    expect(session.update([{ ...next, eyes: "R" }])).toEqual({ ok: true });
    expect(status().eyeEnabledSince).toEqual({ A: { R: 3 } });
    expect(session.update([{ ...next, eyes: "stereo" }])).toEqual({ ok: true });
    expect(status().eyeEnabledSince).toEqual({ A: { L: 5, R: 3 } });
  } finally {
    await session.stop();
  }
});

it("starts, edits and stops an all-moving roster before any visit is accepted", async () => {
  vi.mocked(runVisitPasses).mockImplementationOnce(async ({ onIdle, signal }) => {
    onIdle!();
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
  });
  const arm = vi.fn(), disarm = vi.fn();
  const { session, status, releasePreviews } = setup({
    size: { width: 1440, height: 1080 }, arm, disarm, toAngle: () => ({ x: 0.01, y: 0 }),
  });
  const [object, ring] = rigTargets();
  const { location } = demoTargets()[0];
  if (location.kind !== "track") throw new Error("Expected a moving object");
  object.location = location;
  const short = { ...location, maxAgeUs: 10_000 };
  expect(await session.start([{ ...object, location: short }])).toMatchObject({
    ok: false, reason: expect.stringMatching(/at least 49 ms/),
  });
  expect(armVisitCamera).not.toHaveBeenCalled();
  expect(await session.start([object])).toEqual({ ok: true });
  expect(status()).toMatchObject({ phase: "running", visits: 0, targetId: null, tracks: [{ status: "seeding" }] });
  const key = arm.mock.calls[0][0];
  for (const atUs of [1_000, 31_000]) {
    session.onTrackBatch({ seq: atUs, deviceTimestamp: BigInt(atUs) * 1000n,
      targets: [{ id: key, bbox: location.roi, ok: true, kernel: "kcf", updateMs: 0.1 }] }, { atUs, offsetNs: 0n });
  }
  const { roster, predictor } = vi.mocked(runVisitPasses).mock.calls[0][0];
  expect(predictor.predict(roster.get("A")!, 51_000)).toEqual({ x: 0.01, y: 0 });
  session.onTrackBatch({ seq: 32_000, deviceTimestamp: 0n,
    targets: [{ id: key, bbox: location.roi, ok: true, kernel: "kcf", updateMs: 0.1 }],
  }, null, "Wide frame timestamp missing");
  expect(predictor.predict(roster.get("A")!, 51_000)).toEqual({ x: 0.01, y: 0 });
  const outside = { ...location, roi: { ...location.roi, x: 1430 } };
  expect(session.update([{ ...object, location: outside }]).ok).toBe(false);
  const expired = { ...ring, location: { ...location, maxAgeUs: 50_000 } };
  expect(session.update([expired])).toMatchObject({ ok: false, reason: expect.stringMatching(/at least 78 ms/) });
  expect(session.update([{ ...object, eyes: "R" }, ring]).ok).toBe(true);
  expect(arm).toHaveBeenCalledOnce();
  expect(session.reseed("A").ok).toBe(true);
  expect(disarm).toHaveBeenCalledWith(key);
  expect(predictor.predict(roster.get("A")!, 51_000)).toBeUndefined();
  expect(session.update([ring]).ok).toBe(true);
  expect(disarm).toHaveBeenCalledWith(arm.mock.calls[1][0]);
  expect(await session.stop()).toEqual({ ok: true });
  expect(releasePreviews).toHaveBeenCalledOnce();
});

it("registers the disarm before ENABLE so a lost reply still disables the mirrors", async () => {
  const { session, controller } = setup();
  controller.enable.mockImplementationOnce(async () => {
    controller.enabled = true;
    throw new Error("ENABLE timed out");
  });
  expect(await session.start(rigTargets())).toMatchObject({ ok: false, reason: expect.stringContaining("ENABLE timed out") });
  expect(controller.disable).toHaveBeenCalledOnce();
  expect(session.phase).toBe("idle");
});

it("releases the mirrors before finishing the recording and does not latch a fault on a recording error", async () => {
  const { session, controller, finishRecording, releasePreviews } = setup();
  finishRecording.mockRejectedValueOnce(new Error("disk full"));
  expect(await session.start(rigTargets())).toEqual({ ok: true });
  expect(await session.stop()).toMatchObject({ ok: false, reason: expect.stringContaining("disk full") });
  expect(controller.actuate).toHaveBeenCalledBefore(finishRecording);
  expect(controller.disable).toHaveBeenCalledBefore(finishRecording);
  expect(finishRecording).toHaveBeenCalledBefore(restoreVisitCamera);
  expect(session.phase).toBe("idle");
  expect(releasePreviews).toHaveBeenCalledOnce();
});

it("disables a pre-enabled controller when the visit release cannot be confirmed", async () => {
  const { session, controller, releasePreviews } = setup();
  controller.enabled = true;
  expect(await session.start(rigTargets())).toEqual({ ok: true });
  vi.mocked(probeVisits).mockResolvedValueOnce({ closed: false, run: 2, pose: Array(8).fill(32768) } as Awaited<ReturnType<typeof probeVisits>>);
  expect(await session.stop()).toMatchObject({ ok: false, reason: expect.stringContaining("Cannot confirm visit release") });
  expect(controller.disable).toHaveBeenCalledOnce();
  expect(session.phase).toBe("fault");
  expect(releasePreviews).not.toHaveBeenCalled();
});

it("ends in fault when the mirrors do not disable", async () => {
  const { session, controller, releasePreviews } = setup();
  expect(await session.start(rigTargets())).toEqual({ ok: true });
  controller.disable.mockRejectedValue(new Error("Request timeout"));
  expect(await session.stop()).toMatchObject({ ok: false, reason: expect.stringContaining("did not disable") });
  expect(controller.disable).toHaveBeenCalledTimes(2);
  expect(session.phase).toBe("fault");
  expect(releasePreviews).not.toHaveBeenCalled();
});

it("restores both previews if the second camera refuses the short free-running exposure", async () => {
  const { session, releasePreviews } = setup();
  vi.mocked(primeVisitCameras).mockRejectedValueOnce(new Error("R camera refused short preview exposure"));
  expect(await session.start(rigTargets())).toMatchObject({ ok: false, reason: expect.stringContaining("R camera") });
  expect(vi.mocked(snapshotVisitCamera).mock.calls.map(([camera]) => camera.serial)).toEqual(["L", "R"]);
  expect(armVisitCamera).not.toHaveBeenCalled();
  expect(vi.mocked(restoreVisitCamera).mock.calls.map(([camera]) => camera.serial)).toEqual(["R", "L"]);
  expect(restoreVisitCamera).toHaveBeenCalledBefore(releasePreviews);
  expect(session.phase).toBe("idle");
});

it("accepts a 10 ms object exposure and rejects a longer live edit", async () => {
  const { session } = setup();
  const [target] = rigTargets(10_000);
  expect(await session.start([target])).toEqual({ ok: true });
  try {
    expect(session.update([{ ...target, program: { kind: "object", exposureUs: 10_100 } }])).toMatchObject({
      ok: false, reason: "Object exposure outside live limits",
    });
  } finally {
    await session.stop();
  }
});

it("unwinds both partially armed cameras on setup failure and enters fault when restoration fails", async () => {
  const { session, controller, releasePreviews } = setup();
  vi.mocked(armVisitCamera)
    .mockResolvedValueOnce({} as Awaited<ReturnType<typeof armVisitCamera>>)
    .mockRejectedValueOnce(new Error("TriggerWidth unavailable"));
  vi.mocked(restoreVisitCamera).mockImplementationOnce(() => { throw new Error("restore failed"); });
  const result = await session.start(rigTargets());
  expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/TriggerWidth.*restore failed/) });
  expect(restoreVisitCamera).toHaveBeenCalledTimes(2);
  expect(controller.enable).not.toHaveBeenCalled();
  expect(releasePreviews).not.toHaveBeenCalled();
  expect(session.phase).toBe("fault");
  expect(report).toHaveBeenCalledExactlyOnceWith("multi-fovea", expect.stringMatching(/TriggerWidth.*restore failed/), "error");
});

vi.mock("core/Tracker", () => ({ createMultiTracker: vi.fn() }));
vi.mock("@orchestrator/controller", () => ({ activeController: vi.fn() }));
vi.mock("@orchestrator/calibration", () => ({ acquireTriple: vi.fn(),
  watchMirrorDynamics: async () => ({ decision: { mode: "baseline", lpf: 120, reason: "No pair" }, dispose() {} }),
  loadIntrinsic: async ({ serial }: { serial: string }) => ({
    undistort: { fov: { y: (serial === "L" ? 2.5 : 2) * Math.PI / 180 } },
  }),
}));
vi.mock("@orchestrator/camera", () => ({ cameraConfigPath: () => [] }));
vi.mock("@orchestrator/store-hub", () => ({ read: async () => ({}), subscribe: () => () => {} }));
vi.mock("@modules/multi-fovea/recording", () => ({
  createMultiFoveaRecording: () => ({
    active: false,
    async start() { this.active = true; return true; },
    async stop() { this.active = false; return true; },
  }),
}));

function trackerFeed() {
  const pending = Promise.withResolvers<IteratorResult<MultiTrackResult, undefined>>();
  const done = { done: true, value: undefined } as const;
  const iterator = {
    next: vi.fn(() => pending.promise),
    return: vi.fn(async () => {
      pending.resolve(done);
      return done;
    }),
  };
  const tracker = { [Symbol.asyncIterator]: () => iterator, arm: vi.fn(), disarm: vi.fn(), release: vi.fn() };
  return { pending, done, iterator, tracker };
}

async function connectedSession(feed = trackerFeed(), rig = { controller: undefined as string | undefined, L: "L", R: "R" }) {
  const { Channel, topic } = await import("@lib/orchestrator/protocol");
  const { createEndpointPair } = await import("./fake-endpoint");
  const { default: multiFoveaSession } = await import("@modules/multi-fovea/session");
  const { activeController } = await import("@orchestrator/controller");
  const { acquireTriple } = await import("@orchestrator/calibration");
  const { nodeId } = await import("@lib/orchestrator/graph-contract");
  const { createMultiTracker } = await import("core/Tracker");
  vi.mocked(createMultiTracker).mockReturnValue(feed.tracker as unknown as MultiKcfTracker);
  const { controller } = setup();
  controller.serialNumber = rig.controller;
  vi.mocked(activeController).mockReturnValue(controller as unknown as Controller);
  const cam = (serial: string) => ({
    camera: { serial, clockCalibration: { jitterNs: 5_000n }, getFeatureInt: () => 500,
      frame_rate_range: { max: 50 }, exposure: 2_000 },
    async reconfigure(fn: () => void) { fn(); }, release() {},
  });
  const graph = new Set<string>();
  const fit = { A2V: {}, V2A: {}, A2H: {} };
  vi.mocked(acquireTriple).mockResolvedValue({
    leases: { L: cam(rig.L), R: cam(rig.R), C: cam("C") },
    inputs: { LE: fit, RE: fit, CI: {}, config: {} },
    conv: { A2V: demoRig().motion.A2V, A2P: { C: () => ({ x: 100, y: 100 }) } },
    undistort: { center: { x: 250, y: 250 }, focal: { x: 1000, y: 1000 }, angular: () => [{ x: 0, y: 0 }] }, settleTimeUs: 0,
  } as unknown as Awaited<ReturnType<typeof acquireTriple>>);
  const session = multiFoveaSession({
    connect(id: string) { graph.add(id); return { spec: {} }; },
    disconnect(id: string) { graph.delete(id); },
  } as Parameters<typeof multiFoveaSession>[0], {
    advertise: () => 0, attach() {}, detach() {}, unadvertise() {},
  }, { rawPipes: {} } as Parameters<typeof multiFoveaSession>[2]);
  const [a, b] = createEndpointPair();
  const server = new Channel(a), client = new Channel(b);
  session.attach(server);
  const telemetry: Record<string, unknown> = {};
  const status: { error?: string | null } = {};
  client.on(topic.telemetry("multi-fovea"), patch => Object.assign(telemetry, patch));
  client.on(topic.status("multi-fovea"), patch => Object.assign(status, patch));
  const call = (command: string, arg?: unknown) => client.request(topic.command("multi-fovea", command), arg);
  session.subscribe(server);
  await vi.waitFor(() => expect(telemetry).toMatchObject({ ready: true, rolling: { available: true } }));
  return { session, telemetry, status, call, controller, graph, nodeId };
}

it("closes the tracker iterator and waits for the pending read before releasing", async () => {
  const feed = trackerFeed();
  // Native return resolves independently of the pending next() promise.
  feed.iterator.return.mockImplementationOnce(async () => feed.done);
  const { session, status } = await connectedSession(feed);
  try {
    expect(feed.iterator.next).toHaveBeenCalledOnce();
    session.dispose();
    const drained = session.drained();
    await vi.waitFor(() => expect(feed.iterator.return).toHaveBeenCalledOnce());
    expect(feed.tracker.release).not.toHaveBeenCalled();
    feed.pending.reject(new Error("Camera closed during teardown"));
    await drained;
    expect(feed.tracker.release).toHaveBeenCalledOnce();
    expect(feed.iterator.next).toHaveBeenCalledOnce();
    expect(status.error).toBeNull();
    expect(report).not.toHaveBeenCalled();
  } finally {
    feed.pending.resolve(feed.done);
    session.dispose();
    await session.drained();
  }
});

it.each([
  ["rejection", "Center camera disconnected"],
  ["completion", "Result stream ended unexpectedly"],
])("stops the active run after tracker %s", async (kind, message) => {
  const feed = trackerFeed();
  const { session, telemetry, status, call, controller, graph } = await connectedSession(feed);
  try {
    const request = { targets: rigTargets() };
    expect(await call("startRolling", request)).toEqual({ ok: true });
    if (kind === "rejection") feed.pending.reject(new Error(message));
    else feed.pending.resolve(feed.done);
    const reason = `Wide camera tracking failed (${message})`;
    await vi.waitFor(() => expect(telemetry).toMatchObject({
      ready: false, rolling: { available: false, phase: "fault", error: reason },
    }));
    expect(status.error).toBe(reason);
    expect(report).toHaveBeenCalledWith("multi-fovea", reason);
    expect(controller.disable).toHaveBeenCalledOnce();
    expect(graph.size).toBe(0);
    expect(await call("startRolling", request)).toEqual({ ok: false, reason });
    expect(feed.iterator.return).toHaveBeenCalledOnce();
  } finally {
    session.dispose();
    await session.drained();
  }
  expect(feed.iterator.return).toHaveBeenCalledOnce();
  expect(feed.tracker.release).toHaveBeenCalledOnce();
});

it("keeps recording through empty rosters and releases both previews on stop", async () => {
  const { session, telemetry, call, controller, graph, nodeId } = await connectedSession();
  const restoring = Promise.withResolvers<void>();
  try {
    expect(telemetry.rollingScanDefaults).toMatchObject({
      L: { ring: { scan_amp: 0.69, scan_hz: 50, opticalAmplitude: 1 }, strip: { scan_hz: 50 } },
      R: { ring: { scan_hz: 50 }, strip: { scan_amp: 0.8, scan_hz: 50 } },
      stereo: { ring: { scan_amp: 0.69, scan_hz: 50 }, strip: { scan_amp: 0.8, scan_hz: 50 } },
    });
    const ring = telemetry.rollingScanDefaults!.stereo.ring;
    expect(autoScanAmplitude(ring, 25)).toBe(0.8);
    expect(autoScanAmplitude(ring, 50)).toBe(0.69);
    expect(autoScanAmplitude(ring, 50, true)).toBe(0.51);
    expect(autoScanAmplitude(ring, 200)).toBe(0.17);
    expect(await call("startRecording", { path: "idle" })).toBe(false);
    const request = { targets: rigTargets() };
    expect(await call("startRolling", request)).toEqual({ ok: true });
    expect(graph).toEqual(new Set([nodeId.convert("L"), nodeId.convert("R")]));
    expect(await call("startRecording", { path: "rolling" })).toBe(true);
    expect(await call("updateRolling", { targets: rigTargets(8_000) })).toEqual({ ok: true });
    expect(await call("updateRolling", { targets: [] })).toEqual({ ok: true });
    expect(await call("updateRolling", { targets: [{ ...rigTargets()[0], id: "D" }] })).toEqual({ ok: true });
    expect(telemetry.rolling).toMatchObject({ phase: "running", targetId: null, revisions: { D: 1 } });
    expect(session.busyReason()).toBe("recording in progress");
    controller.disable.mockReturnValueOnce(restoring.promise);
    const stop = call("stopRolling");
    await vi.waitFor(() => expect(session.busyReason()).toBe("Stopping rolling visits"));
    expect(await call("startRecording", { path: "transition" })).toBe(false);
    restoring.resolve();
    expect(await stop).toEqual({ ok: true });
    expect(session.busyReason()).toBeNull();
    expect(graph.size).toBe(0);
  } finally {
    restoring.resolve();
    session.dispose();
    await session.drained();
  }
});

it("publishes the calibrated rig's scan defaults before the first start", async () => {
  vi.mocked(armVisitCamera).mockImplementation(async lease => ({
    serial: lease.camera.serial, budget: { ...demoRig().cameras.L, overlap: false, guardUs: 2_000, readoutUs: 12_000 },
  } as Awaited<ReturnType<typeof armVisitCamera>>));
  const { session, telemetry, call } = await connectedSession(undefined, { controller: "19160280", L: "24044020", R: "24155467" });
  try {
    const before = structuredClone(telemetry.rollingScanDefaults);
    expect(await call("startRolling", { targets: rigTargets() })).toEqual({ ok: true });
    expect(telemetry.rollingScanDefaults).toEqual(before);
  } finally {
    session.dispose();
    await session.drained();
  }
});

it("cancels a pending start and restores both cameras before releasing the session", async () => {
  const { session, telemetry, call, graph } = await connectedSession();
  const primed = Promise.withResolvers<void>();
  vi.mocked(primeVisitCameras).mockReturnValueOnce(primed.promise);
  try {
    const start = call("startRolling", { targets: rigTargets() });
    await vi.waitFor(() => expect(primeVisitCameras).toHaveBeenCalled());
    const stop = call("stopRolling");
    await vi.waitFor(() => expect(telemetry.rolling).toMatchObject({ phase: "stopping" }));
    primed.resolve();
    expect(await start).toMatchObject({ ok: false });
    expect(await stop).toEqual({ ok: true });
    expect(restoreVisitCamera).toHaveBeenCalledTimes(2);
    expect(runVisitPasses).not.toHaveBeenCalled();
  } finally {
    primed.resolve();
    session.dispose();
    await session.drained();
  }
  expect(graph.size).toBe(0);
});

it("blocks another tour if camera restoration fails", async () => {
  const { session, telemetry, call, graph } = await connectedSession();
  try {
    const request = { targets: rigTargets() };
    expect(await call("startRolling", request)).toEqual({ ok: true });
    vi.mocked(restoreVisitCamera).mockImplementationOnce(() => { throw new Error("camera restore failed"); });
    expect(await call("stopRolling")).toMatchObject({ ok: false, reason: expect.stringContaining("camera restore failed") });
    expect(telemetry.rolling).toMatchObject({ phase: "fault" });
    expect(await call("startRolling", request)).toMatchObject({ ok: false });
  } finally {
    session.dispose();
    await session.drained();
  }
  expect(graph.size).toBe(0);
});

it("bounds the ring editor by the active rig and reports a rejected drag once", async () => {
  const { session, status } = setup();
  const targets = rigTargets();
  const b = targets[1];
  if (b.program.kind !== "ring" || b.location.kind !== "fixed") throw new Error("Expected fixed ring");
  expect(await session.start(structuredClone(targets))).toEqual({ ok: true });
  try {
    const query = { eyes: b.eyes, center: b.location.angle, distanceMm: null, profile: b.program.profile };
    const limit = session.scanAmplitudeLimit(query)!.limit;
    expect(limit).toBeGreaterThan(0.1);
    expect(limit).toBeLessThan(3.47);
    for (const amp of [3.47, 3.46]) {
      b.program.profile.scan_amp = amp;
      expect(session.update(structuredClone(targets))).toMatchObject({ ok: false, reason: expect.stringContaining("1.5 V/ms") });
    }
    expect(report).toHaveBeenCalledTimes(1);
    expect(status().targets[1].program).toMatchObject({ profile: { scan_amp: 0.1 } });
    b.program.profile.scan_amp = limit;
    expect(session.update(structuredClone(targets))).toEqual({ ok: true });
    b.program.profile.scan_hz = 20;
    expect(session.scanAmplitudeLimit(query)!.limit).toBeGreaterThan(limit);
  } finally {
    await session.stop();
  }
});

it("restores a stale faster filter while disabled and confirms it before arming", async () => {
  const { session, controller, status } = setup();
  const baseline = await controller.visitSettings();
  controller.visitSettings = vi.fn().mockResolvedValueOnce({ ...baseline, lpf: 160 }).mockResolvedValue(baseline);
  expect(await session.start(rigTargets())).toEqual({ ok: true });
  expect(controller.setLPF).toHaveBeenCalledExactlyOnceWith(120);
  expect(controller.visitSettings).toHaveBeenCalledTimes(2);
  expect(controller.setLPF).toHaveBeenCalledBefore(armVisitCamera);
  expect(status().dynamics?.mode).toBe("baseline");
  await session.stop();
});

it.each([false, true])("blocks an unverified filter without arming cameras (enabled %s)", async enabled => {
  const { session, controller, releasePreviews } = setup();
  const baseline = await controller.visitSettings();
  controller.enabled = enabled;
  controller.visitSettings = async () => ({ ...baseline, lpf: 160 });
  expect(await session.start(rigTargets())).toMatchObject({ ok: false, reason: expect.stringContaining("120 Hz") });
  expect(controller.setLPF).toHaveBeenCalledTimes(enabled ? 0 : 1);
  expect(armVisitCamera).not.toHaveBeenCalled();
  expect(controller.enable).not.toHaveBeenCalled();
  expect(releasePreviews).not.toHaveBeenCalled();
  expect(session.phase).toBe("fault");
});

it("revokes shadow work without interrupting the running baseline", async () => {
  const dispose = vi.fn();
  let invalidate!: () => void;
  const { session, status, controller } = setup(undefined, undefined, {
    inputs: {} as never,
    watch: async (_controller, _settings, onInvalidated) => {
      invalidate = onInvalidated;
      return { decision: { mode: "qualified", lpf: 120, revision: "test" } as never, dispose };
    },
  });
  expect(await session.start(rigTargets())).toEqual({ ok: true });
  expect(status().dynamics).toMatchObject({ mode: "shadow", revision: "test" });
  invalidate();
  expect(status().dynamics).toMatchObject({ mode: "baseline", lpf: 120 });
  expect(session.phase).toBe("running");
  expect(controller.disable).not.toHaveBeenCalled();
  await session.stop();
  expect(dispose).toHaveBeenCalledOnce();
});
