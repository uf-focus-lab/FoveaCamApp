// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Against the fake controller: a refused visit list or follow leaves the
// running tour untouched (no gap in its exposures) and names the offending
// visit; scan() and probe() report the planner's scan timing, minimum-time
// turns included; a rotated raster sweeps along its axis; exposure events
// linked into native frame bricks name each frame's batch, so a raster stack
// follows a phase-anchor change without restarting and restarts on a dropped
// frame, and an alternating brick pairs frames whose stamps jitter off
// cadence; links survive either teardown order.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, type MotionFault, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { BrickPipe, bands, frame } from "./support/motion-controller-bricks.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("76-motion-programs: skipped (requires openpty)");
  process.exit(0);
}

const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
let motion = open(device);
const exposures: ExposureRecord[] = [];
const faults: MotionFault[] = [];
const listen = () => {
  motion.onExposure((r) => exposures.push(r));
  motion.onFault((f) => faults.push(f));
};
listen();
const report: string[] = [];
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? Number(x) : x));

/** Largest gap between consecutive planned opens of `records`, µs. */
const maxGap = (records: ExposureRecord[]) => {
  const opens = records.map((r) => Number(r.plannedOpenUs)).sort((a, b) => a - b);
  return Math.max(...opens.slice(1).map((o, i) => o - opens[i]!));
};

const stampOf = (r: ExposureRecord) => r.left?.riseNs ?? r.right?.riseNs ?? r.triggerNs!;
/** Exposures that fired, and so produced a frame. */
const fired = (records: ExposureRecord[]) => records.filter((r) => r.triggerNs !== null);

/** The fake controller fires a trigger up to this late; past it, never. */
const FAKE_TOLERANCE_US = 2000;

/**
 * Asserts each record is Ok, or off only because the fake controller's own
 * loop (a JS worker on a loaded host) reached a trigger queued in time late:
 * within its tolerance it fired, Short; past it, it never fired, Late with no
 * frame. Returns false for the latter: the run has a hole no camera made.
 */
async function okOrFakeLate(records: ExposureRecord[]) {
  const { log } = await fake.query();
  let whole = true;
  for (const r of records.filter((x) => x.status !== "Ok")) {
    const fire = log.lateFires.find((f) => f.id === r.id && f.open === Number(r.plannedOpenUs));
    assert(fire && fire.queuedAt + 1000 <= fire.open, `exposure ${r.id} ${r.status}`);
    const stalled = fire.firedAt - fire.open > FAKE_TOLERANCE_US;
    assert(stalled ? r.status === "Late" && r.triggerNs === null : r.status === "Short" && r.triggerNs !== null,
      `exposure ${r.id} ${r.status} fired ${fire.firedAt - fire.open} µs late`);
    whole &&= !stalled;
  }
  return whole;
}

/** Records of `ids` in planned order, waiting until `n` have arrived. */
async function recordsOf(ids: number[], n: number, ms = 3000) {
  await waitUntil(() => exposures.filter((r) => ids.includes(r.requestId!)).length >= n, ms, `${n} exposures`);
  return exposures.filter((r) => ids.includes(r.requestId!)).sort((a, b) => Number(a.plannedOpenUs - b.plannedOpenUs));
}

try {
  motion.follow("both", { volts: { x: 0, y: 0 } });
  await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");

  // ---- a refused edit leaves the running tour untouched ----
  {
    await motion.visits(
      [
        { id: 7, target: { volts: { x: 20, y: 0 } }, settleUs: 500, dwellUs: 2000 },
        { id: 8, target: { volts: { x: -20, y: 5 } }, settleUs: 500, dwellUs: 2000 },
      ],
      { repeat: true },
    );
    await sleep(500);
    const revision = motion.probe().lanes.map((l) => l.program.revision);
    assert(motion.probe().lanes.every((l) => l.program.kind === "tour"));
    const from = exposures.length;
    const fault = faults.length;
    await sleep(300);
    const thrown = async (call: () => unknown) => {
      try {
        await call();
      } catch (e) {
        return e as Error & { code: string; lane: string | null; index: number | null };
      }
      assert.fail("refused by the call");
    };
    const outOfRange = [
      await thrown(() =>
        motion.visits([
          { target: { volts: { x: 10, y: 0 } }, dwellUs: 2000 },
          { target: { volts: { x: 300, y: 0 } }, dwellUs: 2000 },
        ]),
      ),
      await thrown(() => motion.follow("both", { volts: { x: 300, y: 0 } })),
      await thrown(() => motion.follow("R", { angles: { x: 0, y: -300 } })),
    ];
    assert.deepEqual(
      outOfRange.map((e) => [e.code, e.lane, e.index]),
      [
        ["Range", "L", 1],
        ["Range", "L", null],
        ["Range", "R", null],
      ],
    );
    await sleep(600);
    const trialUs = motion.probe().planning.trialMaxUs;
    const refused = faults.slice(fault).filter((f) => f.kind === "plan");
    assert.equal(refused.length, 0, `refusals: ${json(refused)}`);
    const tour = exposures.slice(from).filter((r) => r.origin === "visit");
    assert(tour.every((r) => r.visitId === 7 || r.visitId === 8), "the old tour goes on");
    const before = exposures.slice(0, from).filter((r) => r.origin === "visit").slice(-10);
    const gap = maxGap(tour), cadence = maxGap(before);
    assert(gap <= cadence * 1.5 + 1000, `tour gap ${gap} µs across the refusals (cadence ${cadence} µs)`);
    const probe = motion.probe();
    assert(probe.lanes.every((l, e) => l.state === "streaming" && l.program.kind === "tour" && l.program.revision === revision[e]));
    report.push(`refused edits: ${outOfRange.map((e) => `${e.code}@${e.lane}${e.index ?? ""}`).join(", ")}, tour max gap ${(gap / 1e3).toFixed(1)} ms (cadence ${(cadence / 1e3).toFixed(1)} ms), trial ${trialUs.toFixed(0)} µs`);
  }

  // ---- scan timing as planned and as drawn ----
  {
    const timing = await motion.scan("both", {
      shape: { kind: "snake", rows: 4, rowUs: 6000, blankUs: 1, flybackUs: 1, ampXRad: 0.004, ampYRad: 0.002 },
      fastest: true,
    });
    for (const t of [timing.left!, timing.right!]) {
      assert(t.fastest && t.rows === 4 && t.rowUs === 6000 && t.sweeps.length === 4);
      assert.equal(t.periodUs, 4 * t.rowUs + 3 * t.turnUs + t.backUs);
      assert(t.turnUs > 1 && t.backUs >= t.turnUs, `minimum-time turns: ${json(t)}`);
      // Where the modelled mirror holds each row's line: about the row,
      // never into the next.
      t.sweeps.forEach((w, i) => {
        const row = i * (t.rowUs + t.turnUs);
        assert(w.lengthUs > 0.5 * t.rowUs && w.startUs >= row - t.turnUs && w.startUs + w.lengthUs <= row + t.rowUs + t.turnUs, `row ${i}: ${json(w)}`);
      });
      const valid = t.sweeps.reduce((sum, w) => sum + w.lengthUs, 0) / t.periodUs;
      assert(Math.abs(t.validFraction - valid) < 1e-12);
    }
    await sleep(300);
    const lanes = motion.probe().lanes;
    for (const [e, l] of lanes.entries()) {
      assert.equal(l.program.kind, "scan");
      assert.deepEqual(l.program.timing, e ? timing.right : timing.left, "probe reports the drawn timing");
    }
    const t = timing.left!;
    report.push(`snake 4 x 6 ms fastest: period ${t.periodUs} µs, turn ${t.turnUs} µs, back ${t.backUs} µs, valid ${(t.validFraction * 100).toFixed(1)}%`);

    const ring = await motion.scan("L", { shape: { kind: "ring", periodUs: 20_000, ampRad: 0.002 } });
    assert.equal(ring.right, null);
    assert.deepEqual(ring.left!.sweeps, [{ startUs: 0, lengthUs: 20_000 }]);
    assert.equal(ring.left!.validFraction, 1);
  }

  // ---- a rotated raster sweeps along its axis ----
  {
    const line = await motion.scan("both", {
      shape: { kind: "raster", rows: 1, rowUs: 20_000, blankUs: 1, flybackUs: 1, ampXRad: 0.004, ampYRad: 0, axisRad: Math.PI / 2 },
      fastest: true,
    });
    await sleep(400);
    const now = steadyNowNs();
    const xs: number[] = [], ys: number[] = [];
    for (let k = 0; k < 60; k++) {
      const v = motion.poseAt(now - BigInt(k) * 500_000n)!.left!.volts;
      xs.push(v.x);
      ys.push(v.y);
    }
    const span = (a: number[]) => Math.max(...a) - Math.min(...a);
    // The identity calibration maps rad to V one to one.
    assert(span(ys) > 0.008 * 0.95 && span(xs) < span(ys) / 50, `sweep along y: x ${span(xs).toFixed(4)} V, y ${span(ys).toFixed(4)} V`);
    report.push(`raster at 90°: y span ${span(ys).toFixed(4)} V, x ${span(xs).toFixed(4)} V, back ${line.left!.backUs} µs`);
  }

  motion.follow("both", { volts: { x: 0, y: 0 } });
  await sleep(200);

  // ---- raster stack anchored by linked exposures ----
  {
    const PERIOD = 30_000, PULSE = 8000;
    const stack = new BrickPipe("motion-76/raster", "raster-stack", {
      intervalsNs: [10_000_000n, 10_000_000n, 10_000_000n], pulseWidthsUs: [PULSE, PULSE, PULSE], ambient: false,
    });
    const unlink = motion.linkExposures("L", stack.pipe);
    const expose = (at: bigint, program: number) =>
      [0, 1, 2].map((slot) =>
        motion.expose({ cameras: ["L"], pulseUs: PULSE, atNs: at + BigInt(slot) * 10_000_000n, everyUs: PERIOD, count: 4, always: true, slot, program }));
    // The second program is the same plan on a phase anchor 5 ms later. A
    // trigger the fake never fired leaves a drop the stack pattern does not
    // expect: the run goes again.
    let records: ExposureRecord[] = [];
    for (let run = 1; ; run++) {
      const anchor = steadyNowNs() + 150_000_000n;
      const first = expose(anchor, 1);
      const second = expose(anchor + BigInt(4 * PERIOD + 5000) * 1000n, 2);
      records = await recordsOf([...first, ...second], 24, 2000);
      if (await okOrFakeLate(records)) break;
      assert(run < 3, "the fake controller stalled past its tolerance in 3 runs");
    }
    assert.deepEqual(records.map((r) => r.slot), Array.from({ length: 24 }, (_, i) => i % 3));
    const seen: number[][] = [];
    for (const [i, r] of records.entries()) {
      if (i === 17) continue; // a frame the camera dropped
      seen.push(bands(await stack.push(stampOf(r) + 150_000n, frame(40, r.slot!)), 3));
    }
    const full = [100, 100, 100];
    assert.deepEqual(seen.slice(2, 12), Array(10).fill(full), "first program stacked");
    assert.deepEqual(seen[12], full, "the new phase anchor keeps the stack");
    assert.deepEqual(seen.slice(12, 17), Array(5).fill(full));
    assert.deepEqual(seen[17], [100, 40, 40], "a dropped frame restarts the stack");
    assert.deepEqual(seen[18], [100, 100, 40]);
    assert.deepEqual(seen.slice(19), Array(4).fill(full));
    report.push(`raster stack: ${seen.length} frames named by their exposures, anchor change kept, drop restarted`);

    // Unlinked, the brick falls back on timestamp cadence, which restarts at
    // the anchor move. A camera triggered on time stamps each frame at its
    // planned open; the fake's own fires jitter past the cadence tolerance.
    unlink();
    unlink();
    const third = expose(steadyNowNs() + 100_000_000n, 3);
    const cadence = await recordsOf(third, 12, 2000);
    const fallback: number[][] = [];
    for (const r of fired(cadence)) fallback.push(bands(await stack.push(r.plannedOpenUs * 1000n, frame(40, r.slot!)), 3));
    assert.deepEqual(fallback.slice(-3), Array(3).fill(full), "cadence fallback stacks");

    // Brick first: the link stays inert until unlinked.
    const again = motion.linkExposures("L", stack.pipe);
    stack.release();
    const ids = [motion.expose({ cameras: ["L"], pulseUs: 2000, everyUs: 10_000, count: 5, always: true })];
    await recordsOf(ids, 5);
    again();
    assert.equal(motion.probe().links, 0);
  }

  // ---- alternating difference paired by the exposure schedule ----
  {
    const pair = new BrickPipe("motion-76/alternating", "alternating", { periodNs: 10_000_000n });
    const unlink = motion.linkExposures("L", pair.pipe);
    const ids = [motion.expose({ cameras: ["L"], pulseUs: 6000, atNs: steadyNowNs() + 100_000_000n, everyUs: 10_000, count: 16, always: true })];
    const frames = fired(await recordsOf(ids, 16)).filter((r) => r.occurrence !== 9);
    const A = [20, 90, 220, 255], B = [230, 90, 20, 255];
    const neutral: number[] = [], unpaired: number[] = [];
    let previous = -2;
    for (const r of frames) {
      // Stamps wander 0-4 ms into the pulse: off cadence by more than a quarter period.
      const jitter = BigInt((r.occurrence * 7919) % 5) * 1_000_000n;
      const out = await pair.push(stampOf(r) + jitter, frame(0, -1, r.occurrence % 2 ? B : A));
      if (out[0] === 128 && out[2] === 128) neutral.push(r.occurrence);
      if (r.occurrence !== previous + 1) unpaired.push(r.occurrence);
      previous = r.occurrence;
    }
    assert(unpaired.includes(10), "the dropped frame");
    assert.deepEqual(neutral, unpaired, "only the first frame and those after a drop are unpaired");
    unlink();
    // Stream first: the brick goes back to timestamp cadence.
    const again = motion.linkExposures("L", pair.pipe);
    motion.close();
    again();
    pair.release();
    motion = open(device);
    listen();
    report.push("alternating: paired through 4 ms stamp jitter, one drop");
  }

  assert.throws(() => motion.linkExposures("L", "test/no-such-pipe"), /no node test\/no-such-pipe/);
  const counted = faults.filter((f) => (f.source === "planner" || f.kind === "refused") && f.kind !== "plan");
  assert.equal(counted.length, 0, `planner faults: ${json(counted)}`);
} finally {
  motion.close();
  device.close();
  await fake.stop();
}
console.log(`76-motion-programs: ${report.join("; ")}`);
console.log("76-motion-programs: refusals keep the program, scan timing, rotated raster, exposure links OK.");
