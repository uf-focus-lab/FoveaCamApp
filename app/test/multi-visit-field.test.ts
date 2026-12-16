// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { projectedDecoderAxis } from "@modules/mirror-link/decoder-axis";
import { visitOffset } from "@modules/multi-fovea/planner/scan";
import { replayJsonl, simulateReplay, type ReplayEvent } from "@modules/multi-fovea/planner/replay";
import { demoRig, demoTargets, SimulationClock } from "@modules/multi-fovea/planner/simulation";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";
import { createLinearGridReader } from "@orchestrator/chip-grid-reader";

// The pixels are saved MirrorLink rasters. All visits, counters and timings are simulated.
test("replays delayed strip frames with their original scan profiles across object and ring visits", () => {
  const [object, ring, strip] = demoTargets(true);
  if (strip.program.kind !== "strip") throw new Error("Expected the strip fixture");
  const near = { ...strip, id: "near", distanceMm: 95_000 };
  const far: TargetDefinition = {
    ...strip, id: "far", distanceMm: 170_000,
    program: { ...strip.program, profile: { ...strip.program.profile, scan_axis_deg: 180 } },
  };
  const clock = new SimulationClock(demoRig(), [near, object, ring, far]);
  const reserved = clock.next()!;
  clock.sync([{ ...near, program: object.program }, object, ring, far]);
  const turns = [reserved, clock.next()!, clock.next()!, clock.next()!];
  const arrivals = simulateReplay(turns).flatMap(e => e.kind === "arrival" ? [e.data] : []);
  const delayed = arrivals.findIndex(a => a.kind === "frame" && a.eye === "R" && a.counter === 1);
  expect(delayed).toBeGreaterThanOrEqual(0);
  arrivals.push(...arrivals.splice(delayed, 1));

  const jsonl = replayJsonl(simulateReplay(turns, { arrivals }));
  const events: ReplayEvent[] = jsonl.trim().split("\n").map(line => JSON.parse(line));
  const plans = events.filter(e => e.kind === "planned");
  expect(plans.map(p => p.target.program.kind)).toEqual(["strip", "object", "ring", "strip"]);
  const rasters = new Map([
    ["sim-R/1", "1123-95m-tight-qr-right"],
    ["sim-R/3", "1123-170m-compact-qr-right"],
  ]);
  const decoded = [];
  for (const e of events) {
    if (e.kind !== "association" || !e.frame) continue;
    const raster = rasters.get(`${e.frame.serial}/${e.frame.counter}`);
    if (!raster) continue;
    const { target, schedule } = plans.find(p => p.visit === e.visit)!;
    expect(target.program.kind).toBe("strip");
    const profile = schedule.profile!;
    const axis = projectedDecoderAxis([visitOffset(profile, 0), visitOffset(profile, 1)], { x: 0, y: 0 });
    const data = gunzipSync(readFileSync(new URL(`./fixtures/chip-grid/${raster}.gray.gz`, import.meta.url)));
    const grid = createLinearGridReader().read({ data, width: 1440, height: 1080, channels: 1 }, axis);
    expect(grid.aligned).toBe(true);
    decoded.push({ target: target.id, revision: target.revision, mode: profile.scan_mode,
      counter: e.frame.counter, pitch: grid.geometry!.transverseSpacing! });
  }
  expect(decoded).toMatchObject([
    { target: "near", revision: 1, mode: "linear", counter: 1 },
    { target: "far", revision: 1, mode: "linear", counter: 3 },
  ]);
  expect(Math.abs(decoded[0].pitch - 6.05)).toBeLessThan(.15);
  expect(Math.abs(decoded[1].pitch - 3.38)).toBeLessThan(.15);
});
