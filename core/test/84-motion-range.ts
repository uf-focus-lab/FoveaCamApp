// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Range against the fake controller, in both profiles with Mirror records
// capped at 5 V: the records' limit is the lane's range in each profile, a follow to that very voltage is taken; an
// out-of-range follow (volts or angles) or visit throws with its lane and
// index, a raster too fast for its turns with its shortest period; a linked setpoint out of range is refused to
// its source, as is a target without a number on one axis, and a track measured out of range through onFault; a track coasting past the range brakes inside
// it. The running ring keeps playing through every refusal, the command
// never leaves the range and no lane underruns.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import { Device } from "core/Controller";
import { __testSetpointSource, __testTrackSource, type MirrorRecord, type MotionFault, open } from "core/Motion";
import { MotionController } from "./support/motion-controller.ts";
import { sleep, waitUntil } from "./support/sim.ts";

if (process.platform === "win32") {
  console.log("84-motion-range: skipped (requires openpty)");
  process.exit(0);
}

const D_PER_VOLT = 163.8375;
const LIMIT_V = 5;
const RING_V = 1;
// The controller refuses an ENABLE sooner after the last.
const ENABLE_AGAIN_MS = 5000;
const axis = { resonanceHz: 317, q: 13, gainRadPerVolt: 1 / 1100, delayUs: 25, tiltLimitRad: 0.2 };
const record: MirrorRecord = {
  x: axis,
  y: axis,
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 },
  voltageLimit: LIMIT_V,
  slewVoltsPerMs: 8,
};

const fake = await MotionController.start({ grantLifted: true, records: [record, record] });
const device = new Device(fake.path);
await device.verifyVersion();
const report: string[] = [];
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? Number(x) : x));

type Refused = Error & { code: string; lane: string | null; index: number | null };
const thrown = async (call: () => unknown): Promise<Refused> => {
  try {
    await call();
  } catch (e) {
    return e as Refused;
  }
  assert.fail("refused by the call");
};

for (const profile of ["baseline", "lifted"] as const) {
  const granted = await device.enable({ profile });
  assert.equal(granted.profile, profile);
  const motion = open(device);
  const faults: MotionFault[] = [];
  motion.onFault((f) => faults.push(f));
  motion.setProfile(granted.profile);
  motion.setCalibration({ eyeModels: ["identity", "identity"], mirror: { records: [record, record] }, id: `range-${profile}` });
  const startUs = fake.controllerUs(steadyNowNs());
  let worst = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const pose = motion.poseAt(steadyNowNs());
      for (const eye of [pose?.left, pose?.right])
        if (eye) worst = Math.max(worst, Math.abs(eye.volts.x), Math.abs(eye.volts.y));
      await sleep(2);
    }
  })();
  try {
    await motion.scan("both", { shape: { kind: "ring", periodUs: 50_000, ampRad: RING_V } });
    await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");
    await sleep(300);
    const limits = motion.probe().lanes.map((l) => l.limits.rangeVolts);
    assert(limits.every((v) => Math.abs(v - LIMIT_V) < 0.01), `${profile}: record limit is the range: ${json(limits)}`);
    for (const [e, eye] of (["L", "R"] as const).entries()) motion.follow(eye, { volts: { x: limits[e]!, y: -limits[e]! } });
    await motion.scan("both", { shape: { kind: "ring", periodUs: 50_000, ampRad: RING_V } });
    await waitUntil(() => motion.probe().lanes.every((l) => l.program.kind === "scan" && l.state === "streaming"), 2000, "the ring again");
    await sleep(300);
    const underruns = (await fake.query()).lanes.map((l) => l.underruns);

    const calls = [
      await thrown(() => motion.follow("L", { volts: { x: 6, y: 0 } })),
      await thrown(() => motion.follow("R", { volts: { x: 500, y: 0 } })),
      await thrown(() => motion.follow("L", { angles: { x: 0, y: -5.5 } })),
      await thrown(() => motion.follow("both", { angles: [{ x: 1, y: 0 }, { x: 7, y: 0 }] })),
      await thrown(() =>
        motion.visits([
          { target: { volts: { x: 1, y: 0 } }, dwellUs: 2000 },
          { target: { volts: { x: 0, y: 5.2 } }, dwellUs: 2000 },
        ]),
      ),
    ];
    const snake = { kind: "snake" as const, rows: 4, rowUs: 4000, blankUs: 1000, flybackUs: 3000, ampXRad: 0.5, ampYRad: 0.25 };
    const quick = (await motion.scan("R", { shape: snake, fastest: { periodUs: 10_000 } })).right!;
    const authored = (await motion.scan("R", { shape: snake, fastest: true })).right!;
    assert.equal(quick.periodUs, 10_000, "a period quicker than the caps allow is kept");
    assert(authored.reach === 1 && (quick.reach < 1 || quick.residualD > authored.residualD),
      `with what it lacks reported: ${json([quick.reach, quick.residualD, authored.residualD])}`);
    const before = motion.probe().lanes.map((l) => l.program.revision);
    await motion.scan("both", { shape: { kind: "ring", periodUs: 50_000, ampRad: RING_V } });
    await waitUntil(() => motion.probe().lanes.every((l, e) => l.program.revision > before[e]), 2000, "the ring replaces the snake");
    assert.deepEqual(
      calls.map((e) => [e.code, e.lane, e.index]),
      [
        ["Range", "L", null],
        ["Range", "R", null],
        ["Range", "L", null],
        ["Range", "R", null],
        ["Range", "L", 1],
      ],
      `${profile}: ${calls.map((e) => e.message).join("; ")}`,
    );

    const revision = motion.probe().lanes.map((l) => l.program.revision);
    const from = faults.length;
    const source = __testSetpointSource({ rateHz: 20, volts: { x: 6, y: 0 } });
    const unlink = motion.linkSetpoint("L", source);
    await sleep(300);
    unlink();
    const [refused, emitted] = [source.refused(), source.emitted()];
    source.release();
    assert.deepEqual(Object.keys(refused), ["Range"], `${profile}: linked setpoints refused: ${json(refused)} of ${emitted}`);
    assert(refused.Range! >= 3 && refused.Range! >= emitted - 1, `${profile}: every one: ${json(refused)} of ${emitted}`);

    // ---- a target without a number on one axis, through a link and through the call ----
    for (const bad of [{ x: NaN, y: 0 }, { x: 0, y: NaN }]) {
      const setpoints = __testSetpointSource({ rateHz: 100, volts: bad });
      const drop = motion.linkSetpoint("L", setpoints);
      await waitUntil(() => setpoints.emitted() > 5, 2000, "setpoints emitted");
      drop();
      const answers = setpoints.refused();
      setpoints.release();
      assert.deepEqual(Object.keys(answers), ["Range"], `${profile}: ${bad.x}/${bad.y} linked: ${json(answers)}`);

      const track = __testTrackSource({ rateHz: 100, direction: bad });
      const untrack = motion.linkTrack(9, track);
      await waitUntil(() => track.emitted() > 5, 2000, "tracks emitted");
      untrack();
      track.release();
      await sleep(50);
      const call = await thrown(() => motion.follow("L", { track: 9 }));
      assert.deepEqual([call.code, call.lane], ["Range", "L"], `${profile}: ${bad.x}/${bad.y} called: ${call.message}`);
      motion.dropTrack(9);
      assert.throws(() => motion.follow("L", { volts: bad }), /must be finite/);
    }
    assert.deepEqual(faults.slice(from), []);

    await sleep(100);
    const probe = motion.probe();
    assert.deepEqual(probe.lanes.map((l) => l.program.revision), revision, `${profile}: the ring stays the accepted program`);
    assert(probe.lanes.every((l) => l.state === "streaming" && l.program.kind === "scan"), json(probe.lanes.map((l) => l.state)));
    const radius = [0, 13, 26, 39].map((ms) => {
      const v = motion.poseAt(steadyNowNs() - BigInt(ms * 1e6))!.left!.volts;
      return Math.hypot(v.x, v.y);
    });
    assert(radius.every((r) => Math.abs(r - RING_V) < 0.05), `${profile}: ring goes on: ${json(radius)}`);
    motion.follow("L", { volts: { x: 2, y: 0 } });
    await waitUntil(() => Math.abs(motion.poseAt(steadyNowNs())!.left!.volts.x - 2) < 0.01, 2000, "a finite follow flies");

    // ---- samples stamped a day ahead, then on time ----
    {
      const ahead = { rateHz: 100, velocity: { x: 0.5, y: 0 }, aheadMs: 86_400_000 };
      const x = () => motion.poseAt(steadyNowNs())!.left!.volts.x;
      const told = faults.length;
      const track = __testTrackSource({ ...ahead, direction: { x: 3, y: 0 }, maxAgeUs: 100_000, aheadFirst: 40 });
      motion.setTrack(12, { direction: { x: 2, y: 0 }, atNs: steadyNowNs() });
      motion.follow("L", { track: 12 });
      await sleep(100);
      const untrack = motion.linkTrack(12, track);
      while (track.emitted() < 35) {
        assert(Math.abs(x() - 2) < 0.01, `${profile}: the eye holds: ${x()} V`);
        await sleep(5);
      }
      const names = () => faults.slice(told).map((f) => [f.source, f.kind, f.seq]);
      assert.deepEqual(names(), [["planner", "trackAhead", 12]]);
      await waitUntil(() => x() > 3.4, 3000, "the track on time flies");
      assert.equal(names().length, 1, json(names()));
      untrack();
      track.release();

      const setpoints = __testSetpointSource({ ...ahead, volts: { x: 0, y: 0 }, aheadFirst: 10 });
      const drop = motion.linkSetpoint("L", setpoints);
      await waitUntil(() => x() > 0.3 && x() < 1, 3000, "setpoints on time fly after those ahead");
      drop();
      setpoints.release();
      motion.dropTrack(12);
      assert.equal(names().length, 1, json(names()));
    }

    // ---- tracks: refused where measured out of range, braked inside it when the coast leaves it ----
    const fault = faults.length;
    motion.setTrack(1, { direction: { x: 0, y: 0 }, velocity: { x: 20, y: 0 }, atNs: steadyNowNs(), maxAgeUs: 10e6 });
    motion.follow("L", { track: 1 });
    await sleep(600);
    const coasted = motion.poseAt(steadyNowNs())!.left!.volts;
    assert(coasted.x > LIMIT_V * 0.8 && coasted.x <= LIMIT_V, `${profile}: braked within the range: ${json(coasted)}`);
    motion.setTrack(1, { direction: { x: 6, y: 0 }, atNs: steadyNowNs() });
    await sleep(100);
    const tracked = faults.slice(fault);
    assert.deepEqual(tracked.map((f) => [f.kind, f.lane, f.detail]), [["plan", "L", "Range"]], json(tracked));
    assert(motion.probe().lanes.every((l) => l.state === "streaming"));
    assert(Math.abs(motion.poseAt(steadyNowNs())!.left!.volts.x - coasted.x) < 0.01, `${profile}: the previous measurement stays`);

    const after = (await fake.query()).lanes.map((l) => l.underruns);
    assert.deepEqual(after, underruns, `${profile}: no underrun`);
    report.push(
      `${profile}: range ${limits.map((v) => v.toFixed(2)).join("/")} V, a 10 ms snake flown at ${(quick.reach * 100).toFixed(0)} % of its size within ${quick.residualD.toFixed(0)} d, ${calls.length} calls and ${refused.Range} linked setpoints refused, coast braked at ${coasted.x.toFixed(2)} V`,
    );
  } finally {
    sampling = false;
    await sampler;
    motion.close();
  }
  const endUs = fake.controllerUs(steadyNowNs());
  let played = 0;
  for (const lane of [0, 1]) {
    const t = Array.from({ length: Math.floor((endUs - startUs) / 200) }, (_, i) => startUs + i * 200);
    for (const p of await fake.eval(lane, t)) played = Math.max(played, Math.abs(p.x), Math.abs(p.y));
  }
  played /= D_PER_VOLT;
  assert(worst <= LIMIT_V + 1e-6, `${profile}: command peak ${worst} V`);
  assert(played <= LIMIT_V + 0.01, `${profile}: played peak ${played} V`);
  report[report.length - 1] += `, peak ${worst.toFixed(3)} V commanded, ${played.toFixed(3)} V played`;
  await device.disable();
  await sleep(ENABLE_AGAIN_MS);
}

device.close();
await fake.stop();
console.log(`84-motion-range: ${report.join("; ")}`);
console.log("84-motion-range: record limits, synchronous refusals, link and track refusals, coast brake OK.");
