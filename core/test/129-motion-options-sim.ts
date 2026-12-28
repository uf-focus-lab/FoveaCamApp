// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The options and the record fields that the app uses and no other core test
// passes through the addon: a tour's `quality` and `jumpUs` with each record's
// jump and stray, `prepareVisits`, and a scan's `keepTurns` with exposures
// `throughTransfers` that replace one another by `slot` and carry their
// `residualRad`. That they fly as they should is test/motion-virtual's 104/*
// and 107/*: here each option has to reach the planner and each field to come back.
// virtual
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import type { ScanProgram, Visit, VisitsOptions } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const DEG = Math.PI / 180, PULSE_US = 8000, PERIOD_US = 20_000;
const median = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!;
const rig = await openRig("lifted");
const { m, sim, exposures } = rig;
try {
  for (const eye of ["L", "R"]) await sim.ctl(`strobe ${eye} 30 ${PULSE_US - 20} 5`);
  m.setReadout({ L: 0, R: 0 });

  // ---- a tour's gaps ----
  const visits = [640, 890].map((x, id): Visit =>
    ({ id, target: { angles: dirOf({ x, y: 590 }) }, dwellUs: PULSE_US, pulseUs: PULSE_US, cameras: ["L", "R"] }));
  const fly = async (options: VisitsOptions) => {
    assert.equal(await m.prepareVisits(visits, { repeat: true, ...options }), true, "prepared");
    await m.visits(visits, { repeat: true, ...options });
    await sleep(400);
    const from = exposures.length;
    await sleep(600);
    const records = exposures.slice(from).filter((r) => r.origin === "visit");
    assert(records.length > 10 && records.every((r) => r.status === "Ok" || r.status === "OffPath"), "flown");
    return {
      jumpUs: median(records.map((r) => r.jumpUs!)),
      strayRad: Math.max(...records.map((r) => r.strayRad!)),
      bounds: new Set(records.map((r) => r.jumpBound)),
    };
  };
  const whole = await fly({}), half = await fly({ quality: 0.5 }), manual = await fly({ jumpUs: 9000 });
  console.log(`jumps: whole ${JSON.stringify([whole.jumpUs, whole.strayRad, ...whole.bounds])}, half ${JSON.stringify([half.jumpUs, half.strayRad, ...half.bounds])}, manual ${JSON.stringify([manual.jumpUs, manual.strayRad, ...manual.bounds])}`);
  assert(Math.abs(half.jumpUs / whole.jumpUs - 0.5) < 0.03, `quality 0.5 jumps in ${half.jumpUs} of ${whole.jumpUs} µs`);
  assert(Math.abs(manual.jumpUs - 9000) < 0.03 * 9000, `a jump of 9000 µs takes ${manual.jumpUs}`);
  assert(whole.strayRad > 0 && half.strayRad > whole.strayRad, "a quicker jump strays more");
  m.setReadout({ L: 9000, R: 9000 });
  const held = await fly({ quality: 0 });
  assert(held.jumpUs >= 9000 && held.bounds.has("readout"), `a readout of 9000 µs holds a jump of ${held.jumpUs}, by ${[...held.bounds]}`);
  await m.visits([], { repeat: true });
  await sleep(300);

  // ---- a scan on the turns it has ----
  const scan = (x: number, ampDeg: number, keepTurns: boolean): ScanProgram => ({
    center: { angles: dirOf({ x, y: 590 }) }, fastest: { periodUs: PERIOD_US }, keepTurns,
    shape: { kind: "raster", rows: 1, rowUs: PERIOD_US - 8000, blankUs: 0, flybackUs: 8000, ampXRad: ampDeg * DEG, ampYRad: 0, axisRad: 90 * DEG },
  });
  const phaseAnchorNs = steadyNowNs() + 30_000_000n;
  const start = async (x: number, ampDeg: number, keepTurns: boolean) => {
    await m.prepareScan("L", scan(x, ampDeg, keepTurns));
    return (await m.scan("L", scan(x, ampDeg, keepTurns), { phaseAnchorNs })).left!.sweeps[0]!;
  };
  const found = await start(745, 1, false);
  await sleep(300);
  const from = exposures.length;
  const expose = (slot: number, offsetUs: number, replaces: number[]) => {
    const firstNs = phaseAnchorNs + BigInt(Math.round(found.startUs) + offsetUs) * 1000n, periodNs = BigInt(PERIOD_US) * 1000n;
    return m.expose({ cameras: ["L"], pulseUs: 7000, slot, throughTransfers: true, replaces, everyUs: PERIOD_US, atNs: firstNs + ((steadyNowNs() - firstNs) / periodNs + 1n) * periodNs });
  };
  await sim.ctl(`strobe L 30 ${7000 - 20} 5`);
  const first = expose(3, 200, []);
  await sleep(400);
  const movedFrom = steadyNowNs();
  let kept = found;
  for (let k = 1; k <= 15; k++) {
    kept = await start(745 + k, 1 - 0.2 * k / 15, true);
    await sleep(33);
  }
  const movedTo = steadyNowNs();
  await sleep(400);
  const second = expose(4, 1000, [first]);
  await sleep(400);
  const own = await start(760, 0.8, false);
  console.log(`sweeps: found ${JSON.stringify(found)}, kept ${JSON.stringify(kept)}, own ${JSON.stringify(own)}`);
  // The clean part of a sweep grows by a sample or two as the scan shrinks; turns of its own free far more of it.
  assert(own.lengthUs - kept.lengthUs > 3 * Math.abs(kept.lengthUs - found.lengthUs), "keepTurns flies the turns it has");
  m.cancelExposure(second);
  await sleep(200);
  const records = exposures.slice(from).filter((r) => r.requestId === first || r.requestId === second);
  assert(records.length > 50 && records.every((r) => r.status === "Ok"), JSON.stringify(records.filter((r) => r.status !== "Ok").map((r) => [r.status, r.reason])));
  assert(records.every((r) => r.slot === (r.requestId === first ? 3 : 4)), "each record says its slot");
  const gaps = records.slice(1).map((r, i) => Number(r.triggerNs! - records[i]!.triggerNs!) / 1e3);
  assert(Math.max(...gaps) < 1.5 * PERIOD_US, `a gap of ${Math.max(...gaps)} µs where one replaced the other`);
  const residual = (r: (typeof records)[number]) => r.left!.residualRad! * 1e6;
  const moving = Math.max(...records.filter((r) => r.triggerNs! > movedFrom && r.triggerNs! < movedTo).map(residual));
  const still = median(records.map(residual));
  console.log(`residual: moving ${moving}, still ${still} µrad`);
  assert(moving > 5 * still, `the edit shows in the residual: ${moving} against ${still} µrad`);
  // Its own step, 500 µrad a pixel, as in a scan that no tour preceded (107/centre).
  assert(moving < 1000, `after a tour a dragged scan strays ${moving} µrad, more than the step of an edit`);
} finally {
  await rig.close();
}
console.log("129-motion-options-sim: a tour's jumps and a scan's kept turns reach the planner, and a scan dragged after a tour strays by an edit's step OK.");
