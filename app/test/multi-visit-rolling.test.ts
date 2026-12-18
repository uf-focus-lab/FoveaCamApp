// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { Protocol } from "core/Controller";
import { expect, it, vi } from "vitest";
import { volt2dac } from "@lib/controller-codec";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { runVisitPasses } from "@modules/multi-fovea/planner/rolling";
import { demoRig, demoTargets } from "@modules/multi-fovea/planner/simulation";
import { rigTargets, ROLLING_LIMITS } from "@modules/multi-fovea/planner/defaults";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { steeringField } from "@modules/multi-fovea/planner/field";
import { foveaGains, RollingGains } from "@modules/multi-fovea/planner/gains";
import type { CameraLease } from "@orchestrator/registry";
import type { VisitTransport } from "@orchestrator/visit-controller";

function example() {
  const roster = new TargetRoster();
  roster.sync(demoTargets(true));
  return {
    roster, predictor: new TargetPredictor(), journal: new VisitJournal({ source: "rolling" }),
    rig: { ...demoRig(), preparationUs: 25_000 }, passes: 1, toleranceUs: 2_000,
  };
}

function status(op: number, run: number, staged: number, accepted: number, now = 0) {
  const data = new DataView(new ArrayBuffer(56));
  data.setUint8(0, op);
  data.setUint8(1, Number(!run || op === 15));
  data.setUint32(4, run, true);
  data.setUint32(16, staged, true);
  data.setUint32(20, accepted, true);
  data.setUint32(24, accepted, true);
  data.setBigUint64(32, BigInt(now), true);
  for (let i = 40; i < 56; i += 2) data.setUint16(i, volt2dac(90), true);
  return data.buffer;
}

it.each([
  { toleranceVolts: 0.001, markersPerBank: 6 },
  { toleranceVolts: 0.00035, markersPerBank: 3 },
])("keeps the fixed tour on its 50ms grid through a delayed upload ($markersPerBank markers)", async ({ toleranceVolts, markersPerBank }) => {
  const options = example();
  const targets = rigTargets(10_000).map(target => ({ ...target, eyes: "stereo" as const,
    program: target.program.kind === "object" ? target.program : {
      ...target.program, autoAxis: false,
      profile: { ...target.program.profile, scan_hz: 100, scan_amp: 0.4, scan_window: [0, 1] as [number, number] },
    } }));
  options.roster.sync(targets);
  const ledger = vi.spyOn(options.journal, "event");
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const now = () => Math.floor(performance.now() * 1_000);
  const scheduled: { atUs: number; fn: () => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  function wake() {
    if (timer) clearTimeout(timer);
    if (!scheduled.length) return;
    timer = setTimeout(() => {
      while (scheduled[0]?.atUs <= now()) scheduled.shift()!.fn();
      wake();
    }, Math.max(1, Math.ceil((scheduled[0].atUs - now()) / 1_000)));
  }
  const dispatch = (atUs: number, fn: () => void) => {
    scheduled.push({ atUs, fn });
    scheduled.sort((a, b) => a.atUs - b.atUs);
    wake();
  };
  type Bank = { id: number; atUs: number; endUs: number; count: number; samples: Map<number, ArrayBuffer>;
    marks: { triggerUs: number; endUs: number }[] };
  const cache = new Map<number, Bank["samples"]>();
  let run = 0, accepted = 0, finished = 0, eventCount = 0, banks = 0, reused = 0, frame = 0;
  let active: Bank | undefined, queued: Bank | undefined, staged: Bank | undefined;
  let listener: (packet: ArrayBuffer) => void;
  function event(bank: Bank, kind: number, atUs: number, marker = 255, triggerUs = 0, endUs = 0) {
    const data = new DataView(new ArrayBuffer(88));
    data.setUint8(0, 0xf0);
    data.setUint8(1, kind);
    data.setUint8(3, marker);
    data.setUint32(4, run, true);
    data.setUint32(8, bank.id, true);
    data.setUint32(12, marker === 255 ? 0 : ++frame, true);
    [atUs, triggerUs, endUs, triggerUs + 12, endUs, triggerUs + 13, endUs].forEach((value, i) => {
      data.setBigUint64(16 + 8 * i, BigInt(value), true);
    });
    eventCount++;
    listener(data.buffer);
  }
  function finish(bank: Bank, atUs: number) {
    finished = bank.id;
    active = queued;
    queued = undefined;
    event(bank, 1, atUs);
  }
  const link: VisitTransport = {
    bias: 90, dv: 170, estimatedNowUs: now,
    subscribe: callback => { listener = callback; return () => {}; },
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      if (op === 10) {
        expect(queued).toBeUndefined();
        if (++banks === 4) await new Promise(resolve => setTimeout(resolve, 30));
        run = request.getUint32(1, true);
        expect(request.getUint32(9, true)).toBe(accepted);
        const id = request.getUint32(5, true), atUs = Number(request.getBigUint64(13, true));
        staged = { id, atUs, endUs: request.getUint32(21, true) + atUs,
          count: request.getUint16(27, true), samples: new Map(), marks: [] };
        expect(request.getUint8(29)).toBe(markersPerBank);
        expect(staged.count).toBeGreaterThan(512);
        expect(staged.count).toBeLessThanOrEqual(1024);
        expect(staged.endUs - staged.atUs).toBeLessThanOrEqual(115_000);
      }
      if (op === 11) {
        for (let i = 0; i < request.getUint8(11); i++) {
          const start = 12 + i * 20;
          staged!.samples.set(request.getUint32(start, true), packet.slice(start + 4, start + 20));
        }
      }
      if (op === 12) {
        const triggerUs = staged!.atUs + request.getUint32(11, true);
        staged!.marks.push({ triggerUs, endUs: triggerUs + request.getUint32(15, true) });
      }
      if (op === 17) {
        reused++;
        const source = cache.get(request.getUint32(9, true));
        expect(source).toBeDefined();
        staged!.samples = source!;
      }
      if (op === 13) {
        const bank = staged!;
        expect(bank.samples.size).toBe(bank.count);
        if (active) {
          const spliceUs = Math.min(bank.atUs, active.endUs) - active.atUs;
          const pose = active.samples.get(spliceUs);
          expect(pose).toBeDefined();
          expect(pose).toEqual(bank.samples.get(0));
          const last = active.marks.at(-1)!;
          expect(bank.atUs).toBeGreaterThanOrEqual(last.endUs - Protocol.Limits.MIRROR_LEAD_US);
          expect(bank.atUs).toBeGreaterThanOrEqual(last.triggerUs + options.toleranceUs);
        }
        if (!Array.from(cache.values()).includes(bank.samples)) {
          cache.set(bank.id, bank.samples);
          if (cache.size > Protocol.Limits.VISIT_CACHE_SLOTS) cache.delete(cache.keys().next().value!);
        }
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        const bank = staged!;
        expect(now()).toBeLessThan(bank.atUs);
        accepted = bank.id;
        staged = undefined;
        const previous = active;
        if (previous) queued = bank;
        else active = bank;
        const startAt = Math.max(bank.atUs, previous?.marks.at(-1)?.endUs ?? 0);
        dispatch(startAt, () => {
          if (previous && active === previous) finish(previous, startAt);
          event(bank, 0, startAt);
        });
        bank.marks.forEach(({ triggerUs, endUs }, index) => dispatch(endUs, () => event(bank, 4, endUs, index, triggerUs, endUs)));
        dispatch(bank.endUs, () => { if (active === bank) finish(bank, bank.endUs); });
      }
      const data = new DataView(status(op, run, staged?.id ?? 0, accepted, now()));
      data.setUint32(8, active?.id ?? 0, true);
      data.setUint32(12, queued?.id ?? 0, true);
      data.setUint32(20, finished, true);
      data.setUint32(28, eventCount, true);
      return data.buffer;
    },
  };
  const rig = { ...options.rig, ...ROLLING_LIMITS, entryUs: 4_000, shortObjectSettleUs: 3_000,
    cacheFixedMotion: true, autoReorder: () => true, triggerDelayUs: 5_350,
    responseDelayUs: 5_350, kinetics: { ringLeadUs: 3_000 },
    motion: { ...options.rig.motion, toleranceVolts, maxSlewVoltsPerMs: 8, handoffAdvanceUs: 5_350, transferRampUs: 3_000 } };
  try {
    const completed = expect(runVisitPasses({ ...options, rig, bankFixedVisits: true, passes: 12, link }))
      .resolves.toMatchObject({ planned: 36, skipped: 0 });
    await Promise.all([completed, vi.runAllTimersAsync()]);
    expect(banks).toBe(36 / markersPerBank);
    expect(reused).toBeGreaterThanOrEqual(banks - 2);
    const events = ledger.mock.calls.map(([event]) => event);
    const ids = new Map(events.flatMap(event => event.kind === "planned"
      ? [[event.visit, (event as unknown as { target: { id: string } }).target.id]] : []));
    for (const target of targets) {
      const triggers = events.filter(event => event.kind === "marker" && ids.get(event.visit) === target.id)
        .map(event => Number(event.triggerUs));
      expect(triggers).toHaveLength(12);
      expect(triggers.slice(2).map((time, i) => time - triggers[i + 1])).toEqual(Array(10).fill(50_000));
    }
  } finally {
    if (timer) clearTimeout(timer);
    vi.useRealTimers();
  }
});

it("does not write any commands after a rejected capability probe", async () => {
  const ops: number[] = [];
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe() { throw new Error("unexpected subscription"); },
    async send(packet) {
      ops.push(new Uint8Array(packet)[0]);
      throw new Error("Unknown trajectory operation");
    },
  };
  await expect(runVisitPasses({ ...example(), link })).rejects.toThrow("Unknown trajectory operation");
  expect(ops).toEqual([9]);
});

it.each([false, true])("changes shared gain at a drained boundary (edit during stage: %s)", async duringStage => {
  const options = example();
  const [first, second] = demoTargets(true);
  first.camera = { linked: false, L: { gainDb: 12 }, R: { gainDb: 11 } };
  second.camera = { linked: false, L: { gainDb: 3 }, R: { gainDb: 0 } };
  options.roster.sync([first, second]);
  let run = 0, staged = 0, accepted = 0, nowUs = 0;
  let readoutUntilUs = 0;
  const discards: number[] = [];
  const editGain = () => options.roster.sync([first, { ...second, camera: { ...second.camera!, L: { gainDb: 7 } } }]);
  const writes: { eye: string; nowUs: number; accepted: number; db: number }[] = [];
  function lease(eye: string) {
    let gain = 0;
    return { reconfigure: async (fn: () => void) => fn(), camera: {
      gain_available: true, gain_range: { min: 0, max: 48 }, gain_auto_available: false,
      get gain() { return gain; },
      set gain(db: number) {
        expect(staged).toBe(0);
        gain = db;
        writes.push({ eye, nowUs, accepted, db });
      },
    } } as unknown as CameraLease;
  }
  const leases = { L: lease("L"), R: lease("R") };
  const gains = new RollingGains(leases, foveaGains(leases));
  const turns = vi.spyOn(options.journal, "turn");
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    // The host clock briefly leads the confirmed controller clock.
    estimatedNowUs: () => nowUs === readoutUntilUs - 500 ? nowUs + 1_000 : undefined,
    async send(packet) {
      const req = new DataView(packet), op = req.getUint8(0);
      if (op === 9) nowUs = accepted === 1 && nowUs < readoutUntilUs - 500 ? readoutUntilUs - 500 : nowUs + 5_000;
      if (op === 10) {
        run = req.getUint32(1, true);
        staged = req.getUint32(5, true);
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 13 && duringStage && staged === 1) editGain();
      if (op === 16) {
        discards.push(staged);
        staged = 0;
      }
      if (op === 14) {
        accepted = staged;
        staged = 0;
        if (accepted === 1 && !duringStage) {
          const plan = turns.mock.calls.at(-1)![0];
          if (plan.kind !== "planned") throw new Error("Missing visit gain plan");
          readoutUntilUs = plan.schedule.nextPrevious.L!.endUs + options.rig.cameras.L.readoutUs;
          editGain();
        }
      }
      return status(op, run, staged, accepted, nowUs);
    },
  };
  await expect(runVisitPasses({ ...options, link, gains })).resolves.toMatchObject({ planned: 2, skipped: 0 });
  expect(discards).toEqual(duringStage ? [1] : []);
  expect(writes).toEqual([
    { eye: "L", accepted: 0, nowUs: expect.any(Number), db: 3 },
    { eye: "R", accepted: 0, nowUs: expect.any(Number), db: 11 },
    { eye: "L", accepted: duringStage ? 0 : 1, nowUs: expect.any(Number), db: 7 },
  ]);
  const [[a], [b]] = turns.mock.calls;
  if (a.kind !== "planned" || b.kind !== "planned") throw new Error("Missing visit gain plan");
  if (!duringStage) expect(writes[2].nowUs).toBeGreaterThanOrEqual(readoutUntilUs);
  expect(a.gain?.L).toEqual({ requestedGainDb: 12, physicalGainDb: duringStage ? 7 : 3, digitalGainDb: duringStage ? 5 : 9 });
  expect(b.gain?.L).toEqual({ requestedGainDb: 7, physicalGainDb: 7, digitalGainDb: 0 });
});

it.each(["edit", "during-rearm", "unsupported"] as const)("switches drained camera timing from actual pulses (%s)", async scenario => {
  const options = example();
  const targets = demoTargets(true);
  for (const { program } of targets) {
    if (program.kind === "object") program.exposureUs = 10_000;
    if (program.kind === "ring") {
      program.profile.scan_hz = 100;
      program.profile.scan_window = [0.2, 0.8]; // The full ring still requests 10 ms.
    }
    if (program.kind === "strip") {
      program.profile.scan_hz = 50;
      program.profile.scan_window = [0.25, 0.75]; // This half sweep also requests 10 ms.
    }
  }
  options.roster.sync(targets);
  const rig = { ...options.rig, cameras: {
    L: { ...options.rig.cameras.L, overlap: false },
    R: { ...options.rig.cameras.R, overlap: false },
  } };
  function changePulse() {
    const strip = options.roster.get("C")!;
    if (strip.program.kind !== "strip") throw new Error("Missing strip");
    options.roster.update("C", strip.revision, { program: { ...strip.program,
      profile: { ...strip.program.profile, scan_window: [0.25, 0.8] } } });
  }
  const turns = vi.spyOn(options.journal, "turn");
  const events = vi.spyOn(options.journal, "event");
  let run = 0, staged = 0, accepted = 0, nowUs = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const req = new DataView(packet), op = req.getUint8(0);
      if (op === 9) nowUs += scenario === "edit" && accepted === 2 && switches.length === 1 ? 25_000 : 5_000;
      if (op === 10) {
        run = req.getUint32(1, true);
        staged = req.getUint32(5, true);
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        accepted = staged;
        staged = 0;
        if (scenario === "edit" && accepted === 1) {
          const ring = options.roster.get("B")!;
          options.roster.update("B", ring.revision, { label: "Same pulse" });
        } else if (scenario === "edit" && accepted === 2) changePulse();
      }
      return status(op, run, staged, accepted, nowUs);
    },
  };
  const switches: Array<{ timedUs?: number; accepted: number; nowUs: number }> = [];
  const rearmCameras = async (timedUs?: number) => {
    switches.push({ timedUs, accepted, nowUs });
    if (timedUs !== undefined && scenario === "unsupported") throw new Error("Timed mode unavailable");
    if (timedUs !== undefined && scenario === "during-rearm") changePulse();
    return timedUs === undefined ? rig.cameras : {
      L: { ...rig.cameras.L, overlap: true, timedUs },
      R: { ...rig.cameras.R, overlap: true, timedUs },
    };
  };
  await expect(runVisitPasses({ ...options, rig, link, rearmCameras })).resolves.toMatchObject({ planned: 3, skipped: 0 });
  expect(switches.map(({ timedUs, accepted }) => [timedUs, accepted])).toEqual(
    scenario === "unsupported" ? [[10_000, 0]] : [[10_000, 0], [undefined, scenario === "edit" ? 2 : 0]]);
  const timingEvents = events.mock.calls.map(([event]) => event).filter(event => event.kind === "camera-timing");
  expect(timingEvents.at(-1)).toMatchObject({ cameraMode: "TriggerWidth" });
  if (scenario === "unsupported")
    expect(timingEvents[0]).toMatchObject({ fallbackReason: "Timed mode unavailable" });
  if (scenario === "edit") {
    const ring = turns.mock.calls[1][0];
    if (ring.kind !== "planned") throw Error(ring.reason);
    const lastCloseUs = ring.schedule.startUs + ring.schedule.markers[0].tOffsetUs + 10_000;
    expect(switches[1].nowUs).toBeGreaterThanOrEqual(lastCloseUs + rig.cameras.L.readoutUs + rig.cameras.L.guardUs);
  }
  const strip = turns.mock.calls[2][0];
  if (strip.kind !== "planned") throw Error(strip.reason);
  expect(strip.schedule.markers[0].pulseUs).toBe(scenario === "unsupported" ? 10_000 : 11_000);
});

it.each([false, true])("parks between rosters and checks the retained endpoint before resuming (drift %s)", async drift => {
  const options = example();
  const roster = new TargetRoster();
  const [a, b] = demoTargets(true);
  const turns = vi.spyOn(options.journal, "turn");
  const rosters = vi.spyOn(options.journal, "roster");
  const ops: number[] = [], starts: number[] = [], predecessors: number[] = [];
  const firstSamples: number[][] = [];
  let held = Array(8).fill(volt2dac(90)), endpoint = held;
  let run = 0, staged = 0, accepted = 0, now = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      ops.push(op);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        predecessors.push(request.getUint32(9, true));
        starts.push(Number(request.getBigUint64(13, true)));
      }
      if (op === 11) {
        const sample = (i: number) => Array.from({ length: 8 }, (_, j) =>
          request.getUint16(16 + i * 20 + j * 2, true));
        if (!request.getUint16(9, true)) {
          firstSamples.push(sample(0));
          expect(sample(0)).toEqual(held);
        }
        endpoint = sample(request.getUint8(11) - 1);
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        held = endpoint;
        accepted = staged;
        staged = 0;
        if (accepted === 1) roster.sync([]);
      }
      const reply = new DataView(status(op, run, staged, accepted, now));
      held.forEach((v, i) => reply.setUint16(40 + i * 2, v, true));
      return reply.buffer;
    },
  };
  const waitForEdit = vi.fn()
    .mockImplementationOnce(async () => {
      expect(ops).toEqual([9]);
      roster.sync([{ ...a, enabled: false }]);
    })
    .mockImplementationOnce(async () => {
      expect(ops).toEqual([9]); // No polling for disabled-only edits.
      now = 60_000_000;
      roster.sync([a]);
    })
    .mockImplementationOnce(async () => {
      expect(ops.at(-1)).toBe(14);
      expect(held).not.toEqual(firstSamples[0]);
      if (drift) held[0]++;
      now = 3_600_000_000;
      roster.sync([b]);
    });
  const pending = runVisitPasses({ ...options, passes: 2, roster, link, waitForEdit });
  if (drift) {
    await expect(pending).rejects.toThrow("held pose changed while idle");
    expect(predecessors).toEqual([0]);
  } else {
    await expect(pending).resolves.toEqual({ run: 1, planned: 2, skipped: 0, received: 0 });
    expect(predecessors).toEqual([0, 1]);
    expect(starts[0]).toBe(60_000_000 + options.rig.preparationUs);
    expect(starts[1]).toBeGreaterThanOrEqual(3_600_000_000 + options.rig.preparationUs);
    expect(turns.mock.calls.map(([turn]) => turn.kind === "planned" && turn.target.id)).toEqual(["A", "B"]);
    expect(rosters.mock.calls.map(([targets]) => targets.map(t => t.id))).toEqual([[], ["A"], ["A"], [], ["B"]]);
  }
  expect(waitForEdit).toHaveBeenCalledTimes(3);
  expect(ops.filter(op => op === 15)).toHaveLength(1);
});

it("opens the free bank on STARTED without another status round trip", async () => {
  const options = example();
  let run = 0, staged = 0, accepted = 0, nowUs = 0, startUs = 0;
  let listener: (packet: ArrayBuffer) => void;
  const ops: number[] = [];
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: fn => { listener = fn; return () => {}; },
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      ops.push(op);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        startUs = Number(request.getBigUint64(13, true));
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        accepted = staged;
        staged = 0;
        nowUs = startUs - 4_000;
      }
      const reply = new DataView(status(op, run, staged, accepted, nowUs));
      if (op === 14 && accepted === 2) {
        reply.setUint32(12, accepted, true);
        reply.setUint32(20, 1, true);
        const start = new DataView(new ArrayBuffer(88));
        start.setUint8(0, 0xf0);
        start.setUint8(3, 255);
        start.setUint32(4, run, true);
        start.setUint32(8, accepted, true);
        start.setBigUint64(16, BigInt(startUs), true);
        queueMicrotask(() => { nowUs = startUs; listener(start.buffer); });
      }
      if (accepted > 2) reply.setUint32(28, 1, true);
      return reply.buffer;
    },
  };
  const result = await runVisitPasses({ ...options, link });
  expect(result).toMatchObject({ planned: 3, skipped: 0 });
  const queueIndices = ops.flatMap((op, index) => op === 14 ? [index] : []);
  expect(ops[queueIndices[1] + 1]).toBe(10);
});

it.each([
  { elapsedMs: 0, minimumUs: 6_000 },
  { elapsedMs: 5, minimumUs: 8_000 },
])("learns a calibrated upload lead of $minimumUs µs for consistently early $elapsedMs ms uploads", async ({ elapsedMs, minimumUs }) => {
  const options = example();
  options.roster.sync([demoTargets(true)[0]]);
  const ledger = vi.spyOn(options.journal, "event");
  let cpuNowMs = 0;
  const cpuClock = vi.spyOn(performance, "now").mockImplementation(() => cpuNowMs);
  let run = 0, staged = 0, accepted = 0, nowUs = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, estimatedNowUs: () => nowUs, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        accepted = staged;
        staged = 0;
        nowUs += 1_000;
        cpuNowMs += elapsedMs;
      }
      return status(op, run, staged, accepted, nowUs);
    },
  };
  try {
    await expect(runVisitPasses({ ...options, link, passes: 16, rig: { ...options.rig, preparationUs: 20_000 } }))
      .resolves.toMatchObject({ planned: 16, skipped: 0 });
    expect(ledger.mock.calls.flatMap(([event]) => event.kind === "upload-budget" ? [event] : []))
      .toMatchObject([{ visit: 4, preparationUs: minimumUs }]);
  } finally {
    cpuClock.mockRestore();
  }
});

it.each([
  { repeated: false, cacheFixedMotion: false },
  { repeated: true, cacheFixedMotion: false },
  { repeated: false, cacheFixedMotion: true },
])("recovers from an upload stall ($repeated, fixed cache $cacheFixedMotion)", async ({ repeated, cacheFixedMotion }) => {
  const options = example();
  options.roster.sync([demoTargets(true)[0]]);
  const ledger = vi.spyOn(options.journal, "event");
  const planned = vi.spyOn(options.journal, "turn");
  let cpuNowMs = 0;
  const cpuClock = vi.spyOn(performance, "now").mockImplementation(() => cpuNowMs);
  let run = 0, staged = 0, accepted = 0, nowUs = 0, startUs = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, estimatedNowUs: () => nowUs, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        startUs = Number(request.getBigUint64(13, true));
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        if (staged === 5 || (repeated && staged === 6)) {
          nowUs = startUs + (staged === 5 ? 26_000 : 27_000);
          throw Object.assign(new Error("Missed visit queue deadline"), { code: Protocol.RejectCode.Late });
        }
        nowUs += 1_000;
        // Keep the longest of the first four recovered uploads, even though
        // the following three queues are faster.
        cpuNowMs += staged === (repeated ? 7 : 6) ? 7 : 5;
        accepted = staged;
        staged = 0;
      }
      if (op === 16) staged = 0;
      return status(op, run, staged, accepted, nowUs);
    },
  };
  try {
    await expect(runVisitPasses({ ...options, link, passes: 14,
      rig: { ...options.rig, preparationUs: 20_000, cacheFixedMotion } }))
      .resolves.toMatchObject({ planned: repeated ? 13 : 14, skipped: repeated ? 1 : 0 });
    const changes = ledger.mock.calls.map(([event]) => event).filter(event => event.kind === "upload-budget");
    if (cacheFixedMotion) {
      expect(changes).toMatchObject([
        { visit: 4, preparationUs: 8_000 },
        { visit: 5, preparationUs: 40_000 },
      ]);
      const afterRecovery = planned.mock.calls.map(([turn]) => turn).find(turn => turn.visit === 7);
      expect(afterRecovery).toMatchObject({ kind: "planned" });
      if (afterRecovery?.kind === "planned")
        expect(afterRecovery.schedule.startUs - afterRecovery.schedule.planAtUs).toBe(8_000);
      return;
    }
    expect(changes).toMatchObject([
      { visit: 4, preparationUs: 8_000 },
      { visit: 5, preparationUs: 40_000 },
      ...(repeated ? [{ visit: 6, preparationUs: 75_000 }] : []),
      { visit: repeated ? 10 : 9, preparationUs: 10_000 },
      { visit: repeated ? 14 : 13, preparationUs: 8_000 },
    ]);
  } finally {
    cpuClock.mockRestore();
  }
});

it("plans from a fresh STATUS after a lost poll and checks the run before retrying STOP", async () => {
  const options = example();
  const ops: number[] = [], starts: number[] = [];
  let run = 0, staged = 0, accepted = 0, now = 0, endUs = 0;
  let pollLost = false, stopLost = false;
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      ops.push(op);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        const startUs = Number(request.getBigUint64(13, true));
        starts.push(startUs);
        endUs = startUs + request.getUint32(21, true);
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        accepted = staged;
        staged = 0;
        now = accepted === 2 ? starts[1] - 2_000 : endUs;
      }
      if (op === 9 && accepted === 2 && !pollLost) {
        pollLost = true;
        now += 100_000;
        return new Promise(() => {});
      }
      if (op === 15 && !stopLost) {
        stopLost = true;
        return new Promise(() => {});
      }
      const reply = status(op, run, staged, accepted, now);
      if (op === 14 && accepted === 2) {
        const view = new DataView(reply);
        view.setUint32(12, 2, true); // The second visit is queued when the host polls.
        view.setUint32(20, 1, true);
      }
      return reply;
    },
  };
  await expect(runVisitPasses({ ...options, link })).resolves.toMatchObject({ planned: 3, skipped: 0 });
  const readyUs = starts[1] - 2_000 + 100_000 + options.rig.preparationUs;
  expect(starts[2]).toBeGreaterThanOrEqual(readyUs);
  expect(starts[2]).toBeLessThan(readyUs + 20_000);
  expect(ops.filter(op => op === 9 || op >= 14)).toEqual([9, 9, 14, 14, 9, 9, 14, 15, 9, 15]);
});

it("replans a fixed path when steering changes while its bank is busy", async () => {
  const options = example();
  const turns = vi.spyOn(options.journal, "turn");
  const begins: number[] = [];
  const aim = { x: 0.012, y: -0.005 };
  let steering: typeof aim | undefined;
  const rig = { ...options.rig, cacheFixedMotion: true,
    steering: (target: { id: string }) => target.id === "C" ? steering : undefined };
  let run = 0, staged = 0, accepted = 0, now = 0, endUs = 0, startUs = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        begins.push(staged);
        startUs = Number(request.getBigUint64(13, true));
        endUs = startUs + request.getUint32(21, true);
      }
      if ((op >= 10 && op <= 12) || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        accepted = staged;
        staged = 0;
        now = accepted === 2 ? startUs - 1000 : endUs;
      }
      if (op === 9 && accepted === 2) {
        if (!steering) {
          steering = aim;
          now = startUs;
        } else {
          now += 1000;
        }
      }
      const reply = status(op, run, staged, accepted, now);
      if (op === 14 && accepted === 2) new DataView(reply).setUint32(12, 2, true);
      return reply;
    },
  };
  await expect(runVisitPasses({ ...options, rig, link })).resolves.toMatchObject({ planned: 3, skipped: 0 });
  expect(begins).toEqual([1, 2, 4]);
  expect(turns.mock.calls.at(-1)?.[0]).toMatchObject({ target: { id: "C" }, steering: aim });
});

it.each(["late header", "late seal", "late queue", "late queue after edit", "edited", "new exposure offset"])(
  "preserves the active endpoint after a future visit is rejected (%s)", async reason => {
  const options = example();
  const turns = vi.spyOn(options.journal, "turn");
  const events = vi.spyOn(options.journal, "event");
  let run = 0, staged = 0, accepted = 0, now = 0, startUs = 0;
  const predecessors: number[] = [], discarded: number[] = [];
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        predecessors.push(request.getUint32(9, true));
        startUs = Number(request.getBigUint64(13, true));
        if (reason === "late header" && staged === 2) {
          now = startUs;
          staged = 0;
          throw Object.assign(new Error("Invalid visit start"), { code: Protocol.RejectCode.Late });
        }
        if (reason === "edited" && staged === 2) {
          for (const id of ["A", "B"])
            options.roster.update(id, options.roster.get(id)!.revision, { label: "Edited " + id });
        }
        if (reason === "new exposure offset" && staged === 2) options.rig.triggerDelayUs = 1250;
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 13 && reason === "late seal" && staged === 2) now = startUs;
      if (op === 14) {
        now = startUs;
        if (reason === "late queue after edit" && staged === 2) {
          const other = options.roster.get("A")!;
          options.roster.update(other.id, other.revision, { label: "Edited during QUEUE" });
          throw Object.assign(new Error("Missed visit queue deadline"), { code: Protocol.RejectCode.Late });
        }
        if (reason === "late queue" && staged === 2) throw Object.assign(new Error("Missed visit queue deadline"), { code: Protocol.RejectCode.Late });
        accepted = staged;
        staged = 0;
      }
      if (op === 16) {
        discarded.push(request.getUint32(5, true));
        staged = 0;
      }
      return status(op, run, staged, accepted, now);
    },
  };
  const skips: string[] = [];
  const result = await runVisitPasses({ ...options, link, onSkipped: t => skips.push(t.targetId) });
  const retried = ["late header", "late seal", "late queue"].includes(reason);
  expect(result).toMatchObject({ planned: retried ? 3 : 2, skipped: retried ? 0 : 1 });
  expect(skips).toEqual(retried ? [] : ["B"]);
  expect(discarded).toEqual(reason === "late header" ? [] : [2]);
  expect(predecessors).toEqual(retried ? [0, 1, 1, 3] : [0, 1, 1]);
  expect(events.mock.calls.map(([event]) => event).filter(event => event.kind === "upload-retry")).toMatchObject(
    retried ? [{ pass: 1, visit: 2, targetId: "B" }] : []);
  if (reason === "late queue") {
    expect(events).toHaveBeenCalledWith(expect.objectContaining({
      kind: "upload-budget", targetId: "B", preparationUs: 30_000,
    }));
  }
  if (reason === "new exposure offset") {
    const accepted = turns.mock.calls.flatMap(([turn]) => turn.kind === "planned" ? [turn.schedule.triggerDelayUs] : []);
    expect(accepted).toEqual([0, 1250]);
  }
});

it.each([false, true])("revalidates a staged aim against new motion (moved: %s)", async moved => {
  const options = example();
  options.roster = new TargetRoster();
  const target = options.roster.add(demoTargets()[0]);
  const observe = (atUs: number, x: number) => options.predictor.observe(target, {
    atUs, generation: target.generation, status: "tracked", center: { x, y: 0 },
  });
  observe(-30_000, 0);
  const field = {
    center: { x: 0, y: 0 }, focal: { x: 3000, y: 3000 },
    radii: { L: [1, 1, 1, 1], R: [1, 1, 1, 1] },
    footprint: { L: { width: 30, height: 30 }, R: { width: 30, height: 30 } },
  };
  let run = 0, staged = 0, accepted = 0;
  const ops: number[] = [];
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      ops.push(op);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        observe(1_000, moved ? 0.006 : 0.0001);
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        accepted = staged;
        staged = 0;
      }
      if (op === 16) staged = 0;
      return status(op, run, staged, accepted);
    },
  };
  const onSkipped = vi.fn();
  const result = await runVisitPasses({ ...options, rig: { ...options.rig, field }, link, onSkipped });
  expect(result).toMatchObject({ planned: moved ? 0 : 1, skipped: moved ? 1 : 0 });
  expect(ops).toContain(moved ? 16 : 14);
  if (moved) expect(onSkipped).toHaveBeenCalledWith(expect.objectContaining({ reason: "Target aim moved during upload" }));
});

it.each([false, true])("recovers a tracking visit when its learned upload budget no longer fits (edited: %s)", async edited => {
  const options = example();
  const [definition] = demoTargets();
  if (definition.location.kind !== "track") throw new Error("Expected a moving object");
  options.roster = new TargetRoster();
  options.roster.add({ ...definition, location: { ...definition.location, maxAgeUs: 45_000 } });
  options.rig.preparationUs = 10_000;
  const observe = (atUs: number) => {
    const target = options.roster.get(definition.id)!;
    options.predictor.observe(target, { atUs, generation: target.generation, status: "tracked", center: { x: 0, y: 0 } });
  };
  observe(0);
  let run = 0, staged = 0, accepted = 0, startUs = 0, nowUs = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet);
      const op = request.getUint8(0);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        startUs = Number(request.getBigUint64(13, true));
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        if (staged === 1) {
          nowUs = startUs + 35_000;
          observe(nowUs);
          throw Object.assign(new Error("Missed visit queue deadline"), { code: Protocol.RejectCode.Late });
        }
        nowUs = startUs;
        accepted = staged;
        staged = 0;
      }
      if (op === 16) staged = 0;
      if (op === 9 && accepted) {
        nowUs += 20_000;
        observe(nowUs);
      }
      return status(op, run, staged, accepted, nowUs);
    },
  };
  const onSkipped = vi.fn((turn: { visit: number }) => {
    if (edited && turn.visit === 1) {
      const target = options.roster.get(definition.id)!;
      options.roster.update(target.id, target.revision, { label: "Edited while learning upload time" });
    }
  });
  const result = await runVisitPasses({ ...options, link, passes: edited ? 2 : 3, onSkipped });
  expect(result).toMatchObject({ planned: edited ? 1 : 2, skipped: 1 });
  if (!edited) {
    expect(onSkipped).toHaveBeenLastCalledWith(expect.objectContaining({
      reason: "Track expires before the visit finishes",
    }));
  }
});

it("retains a learned upload lead below the initial budget when a track expires", async () => {
  const options = example();
  const [definition] = demoTargets();
  if (definition.location.kind !== "track") throw new Error("Expected a moving object");
  options.roster = new TargetRoster();
  const target = options.roster.add({ ...definition, location: { ...definition.location, maxAgeUs: 40_000 } });
  const observe = (atUs: number) => options.predictor.observe(target, {
    atUs, generation: target.generation, status: "tracked", center: { x: 0, y: 0 },
  });
  observe(0);
  const ledger = vi.spyOn(options.journal, "event");
  let cpuNowMs = 0;
  const cpuClock = vi.spyOn(performance, "now").mockImplementation(() => cpuNowMs);
  let run = 0, staged = 0, accepted = 0, nowUs = 0, startUs = 0;
  const leadsUs: number[] = [];
  const link: VisitTransport = {
    bias: 90, dv: 170, estimatedNowUs: () => nowUs, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        startUs = Number(request.getBigUint64(13, true));
        leadsUs.push(startUs - nowUs);
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        accepted = staged;
        staged = 0;
        nowUs = startUs - 6_000;
        observe(nowUs);
        cpuNowMs += 5;
        const reply = status(op, run, staged, accepted, nowUs);
        if (accepted === 4) nowUs += 25_000;
        return reply;
      }
      if (op === 9 && accepted) nowUs += 2_000;
      return status(op, run, staged, accepted, nowUs);
    },
  };
  const onSkipped = vi.fn(() => observe(nowUs));
  try {
    await expect(runVisitPasses({ ...options, link, onSkipped, passes: 6,
      rig: { ...options.rig, preparationUs: 20_000 } })).resolves.toMatchObject({ planned: 5, skipped: 1 });
    expect(ledger).toHaveBeenCalledWith(expect.objectContaining({
      kind: "upload-budget", visit: 4, preparationUs: 8_000,
    }));
    expect(onSkipped).toHaveBeenCalledWith(expect.objectContaining({
      visit: 5, reason: "Track expires before the visit finishes",
    }));
    expect(leadsUs.at(-1)).toBe(8_000);
  } finally {
    cpuClock.mockRestore();
  }
});

it("replans one staged visit when a previously unserved track moves during upload", async () => {
  const options = example();
  const [definition] = demoTargets();
  options.roster = new TargetRoster();
  const target = options.roster.add({ ...definition, autoSelected: true, distanceMm: null });
  const frame = { width: 1440, height: 1080 };
  const footprint = { width: 30, height: 30 };
  const field = steeringField(frame, { x: 720, y: 540 }, { x: 3000, y: 3000 },
    { L: footprint, R: footprint }, options.rig.motion.A2V, 170);
  const observe = (atUs: number, x: number) => options.predictor.observe(target, {
    atUs, generation: target.generation, status: "tracked", center: { x, y: 0 },
  });
  observe(0, 0);
  const events = vi.spyOn(options.journal, "event");
  let run = 0, staged = 0, accepted = 0, nowUs = 0, startUs = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        startUs = Number(request.getBigUint64(13, true));
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 13 && staged === 1) {
        nowUs = 20_000;
        observe(nowUs, .006);
      }
      if (op === 14) {
        accepted = staged;
        staged = 0;
        nowUs = startUs;
      }
      if (op === 16) staged = 0;
      return status(op, run, staged, accepted, nowUs);
    },
  };
  await expect(runVisitPasses({ ...options, rig: { ...options.rig, field }, link }))
    .resolves.toMatchObject({ planned: 1, skipped: 0 });
  expect(accepted).toBe(2);
  expect(events).toHaveBeenCalledWith(expect.objectContaining({
    kind: "upload-retry", reason: "Target aim moved during upload", visit: 1,
  }));
});

it.each([
  { atLimit: false, decay: false }, { atLimit: true, decay: false }, { atLimit: false, decay: true },
])("adapts upload lead after reconciled deadline misses ($atLimit, $decay)", async ({ atLimit, decay }) => {
  const options = example();
  const [, ring] = demoTargets(true);
  options.roster.sync([ring]);
  if (atLimit) options.rig.preparationUs = 250_000;
  const turns = vi.spyOn(options.journal, "turn");
  const events = vi.spyOn(options.journal, "event");
  const predecessors: number[] = [];
  let run = 0, staged = 0, accepted = 0, startUs = 0, nowUs = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet);
      const op = request.getUint8(0);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        predecessors.push(request.getUint32(9, true));
        startUs = Number(request.getBigUint64(13, true));
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        if (staged <= 4) {
          nowUs = startUs + 1_000;
          throw Object.assign(new Error("Missed visit queue deadline"), { code: Protocol.RejectCode.Late });
        }
        nowUs = startUs + (decay ? -10_000 : 1_000);
        accepted = staged;
        staged = 0;
      }
      if (op === 16) staged = 0;
      return status(op, run, staged, accepted, nowUs);
    },
  };
  const result = runVisitPasses({ ...options, link, passes: decay ? 24 : 5 });
  if (atLimit) {
    await expect(result).rejects.toThrow("Missed visit queue deadline");
    expect(predecessors).toEqual([0, 0, 0]);
  } else if (decay) {
    await expect(result).resolves.toMatchObject({ planned: 22, skipped: 2 });
    expect(events.mock.calls.map(([event]) => event).filter(event => event.kind === "upload-budget")).toEqual([
      ...[35_000, 45_000, 55_000, 65_000].map(preparationUs => expect.objectContaining({ preparationUs })),
      expect.objectContaining({ visit: 24, preparationUs: 60_000 }),
    ]);
  } else {
    await expect(result).resolves.toMatchObject({ planned: 3, skipped: 2 });
    expect(predecessors).toEqual([0, 0, 0, 0, 0, 5, 6]);
    expect(events.mock.calls.map(([event]) => event).filter(event => event.kind === "upload-retry"))
      .toMatchObject([{ pass: 1, visit: 1 }, { pass: 2, visit: 3 }]);
    const plans = turns.mock.calls.flatMap(([turn]) => turn.kind === "planned" ? [turn.schedule] : []);
    expect(plans).toHaveLength(7);
    expect(plans.every(s => s.phaseWaitUs === 0)).toBe(true);
  }
});

it.each([11, 12, 13, 14, 16])("renews a first run that expires before visit op %i", async expiryOp => {
  const options = example();
  let run = 0, staged = 0, accepted = 0, startUs = 0, now = 0;
  let closed = true;
  const begins: number[][] = [], stops: number[] = [], discards: number[] = [];
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        startUs = Number(request.getBigUint64(13, true));
        closed = false;
        begins.push([run, staged, request.getUint32(9, true)]);
        if (run === 1 && expiryOp === 16) options.roster.update("A", options.roster.get("A")!.revision, { label: "Edited" });
      }
      if (op === 16) discards.push(request.getUint32(1, true));
      if (run === 1 && op >= 11 && op !== 15 && (closed || op === expiryOp)) {
        staged = 0;
        now = startUs;
        closed = true;
        throw Object.assign(new Error("Visit run unavailable"), { code: Protocol.RejectCode.Closed });
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        accepted = staged;
        staged = 0;
        now = startUs;
      }
      if (op === 15) {
        stops.push(request.getUint32(1, true));
        closed = true;
      }
      const reply = new DataView(status(op, run, staged, accepted, now));
      reply.setUint8(1, Number(closed));
      return reply.buffer;
    },
  };
  const edited = expiryOp === 16;
  const pending = runVisitPasses({ ...options, link });
  await expect(pending).resolves.toMatchObject({ run: 2, planned: edited ? 2 : 3, skipped: edited ? 1 : 0 });
  expect(begins).toEqual([[1, 1, 0], [2, 2, 0], [2, 3, 2], ...(edited ? [] : [[2, 4, 3]])]);
  expect(discards).toEqual(expiryOp === 16 ? [1] : []);
  expect(stops).toEqual([2]);
});

it("does not try to stop a run when aborted during the STATUS before BEGIN", async () => {
  const abort = new AbortController();
  const statusRequested = Promise.withResolvers<void>();
  const statusReply = Promise.withResolvers<ArrayBuffer>();
  const ops: number[] = [];
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const op = new Uint8Array(packet)[0];
      ops.push(op);
      if (ops.length === 1) return status(op, 0, 0, 0);
      expect(op).toBe(9);
      statusRequested.resolve();
      return statusReply.promise;
    },
  };
  const pending = runVisitPasses({ ...example(), link, signal: abort.signal });
  await statusRequested.promise;
  abort.abort();
  statusReply.resolve(status(9, 0, 0, 0));
  await expect(pending).rejects.toBe(abort.signal.reason);
  expect(ops).toEqual([9, 9]);
});

it("uses the controller time after auto-ordering to schedule the first reservation", async () => {
  const options = example();
  const ops: number[] = [], starts: number[] = [];
  let run = 0, staged = 0, accepted = 0, now = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      ops.push(op);
      if (op === 9 && ops.length === 2) now = 100_000;
      if (op === 10) {
        run = request.getUint32(1, true);
        staged = request.getUint32(5, true);
        starts.push(Number(request.getBigUint64(13, true)));
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      if (op === 14) {
        accepted = staged;
        staged = 0;
      }
      return status(op, run, staged, accepted, now);
    },
  };
  options.rig.autoReorder = () => true;
  await expect(runVisitPasses({ ...options, link })).resolves.toMatchObject({ planned: 3 });
  expect(ops.slice(0, 3)).toEqual([9, 9, 10]);
  expect(starts[0]).toBeGreaterThanOrEqual(100_000 + options.rig.preparationUs);
});

it.each([11, 14])("acknowledges STOP while visit op %i is pending", async opPending => {
  const abort = new AbortController();
  const reservation = Promise.withResolvers<ArrayBuffer>();
  const sent = Promise.withResolvers<ArrayBuffer>();
  const ops: number[] = [];
  let run = 0;
  const reply = (op: number) => status(op, run, 1, Number(op === 14));
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const op = new Uint8Array(packet)[0];
      ops.push(op);
      if (op === 10) run = 1;
      if (op === opPending) {
        sent.resolve(op === 14 ? reply(op) : packet.slice(0, 9));
        return reservation.promise;
      }
      if (op >= 10 && op <= 12 || op === 17) return packet.slice(0, 9);
      return reply(op);
    },
  };
  const pending = runVisitPasses({ ...example(), link, signal: abort.signal });
  const ack = await Promise.race([pending.then(() => Promise.reject(new Error("Missed operation"))), sent.promise]);
  abort.abort();
  expect(ops.slice(-2)).toEqual([opPending, 15]);
  reservation.resolve(ack);
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(ops.filter(op => op === 15)).toHaveLength(1);
});
