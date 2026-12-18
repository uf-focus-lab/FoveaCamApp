// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
// From app/ with core and test/build/fovea-fw-sim built:
// ../node_modules/.bin/vitest run -c vitest.soak.config.ts test/multi-visit-firmware-soak.ts

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { staticTourLanes } from "./helpers/static-tour-lanes";
import { firmwareSimulator } from "./helpers/simulator";
import { demoRig, demoTargets } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { compileStaticTour } from "@modules/multi-fovea/planner/tour";
import { Controller, type TrajectoryFrameOutcome } from "@orchestrator/controller";

const simulator = firmwareSimulator();
const cameras = new Map([["16", "C"], ["20", "L"], ["5", "R"]]); // Board::camera Line3
it("plays independent eye lanes through protocol v3 across the repeat seam", async () => {
  const roster = new TargetRoster();
  for (const target of demoTargets(true)) {
    if (target.program.kind !== "object") target.program.autoTiming = true;
    roster.add(target);
  }
  const { spec, visits } = compileStaticTour(roster, { ...demoRig(), triggerDelayUs: 5350 });
  const pass = visits.flatMap(({ schedule, target }) => schedule.markers.map(marker => ({
    target: target.id, at: schedule.startUs - visits[0].schedule.startUs + marker.tOffsetUs,
    width: marker.pulseUs, eyes: marker.cameras,
  })));
  // First pass models normal strobes. On the repeat, bracket the requested
  // trigger fall with two simulated edges, independent of host stdout latency.
  const expected = [
    ...pass.map(m => ({ ...m, rise: 300 })),
    ...pass.map(m => ({ ...m, rise: m.width - 1_000 })),
  ];
  const sim = spawn(simulator, ["--loop-us", "20", "--fixed-tick-us", "40"], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: sim.stdout });
  let controller: Controller | undefined;
  try {
    const [announcement] = await once(lines, "line", { signal: AbortSignal.timeout(3000) });
    expect(announcement).toMatch(/^pty \/dev\/(tty|pts\/)/);
    controller = new Controller({
      path: announcement.slice(4), manufacturer: undefined, serialNumber: undefined, pnpId: undefined,
      locationId: undefined, productId: undefined, vendorId: undefined,
    });
    await controller.ready;
    expect(await controller.version).toMatchObject({ major: 3, minor: 4, patch: 0 });
    await controller.enable();
    const lanes = await Promise.all(staticTourLanes(spec).map(async lane => {
      const table = await controller!.uploadTrajectory(lane.spec);
      const frames: TrajectoryFrameOutcome[] = [];
      const pulses = expected.filter(marker => marker.eyes.includes(lane.eye));
      table.onFrame(frame => frames.push(frame));
      return { ...lane, table, frames, pulses };
    }));
    const armNext = (lane: typeof lanes[number], index: number) => {
      const pulse = lane.pulses[index];
      if (pulse) sim.stdin.write(`strobe ${lane.eye} ${pulse.rise} ${pulse.width + 1_000}\n`);
    };
    const edges = { L: [] as string[], R: [] as string[] };
    const index = { L: 0, R: 0 };
    lanes.forEach(lane => armNext(lane, 0));
    lines.on("line", line => {
      const [kind, pin, level] = line.split(" ");
      const eye = kind === "pin" ? cameras.get(pin) : kind === "strobe" ? pin : null;
      if (eye !== "L" && eye !== "R") return;
      edges[eye].push(`${kind} ${level}`);
      if (kind === "pin" && level === "1") armNext(lanes.find(lane => lane.eye === eye)!, ++index[eye]);
    });

    const startUs = await controller.readTimestamp() + 30_000n;
    await Promise.all(lanes.map(lane => lane.table.start(startUs * 1000n, 2)));
    await expect.poll(() => lanes.every(lane => lane.frames.length === lane.pulses.length + 1),
      { timeout: 3000 }).toBe(true);
    await Promise.all(lanes.map(lane => lane.table.dispose()));
    for (const { eye, frames, pulses, table, originalMarkers } of lanes) {
      expect(frames.at(-1)).toMatchObject({ status: "ENDED", cycle: 2 });
      const oneCycle = pulses.length / 2;
      for (const [i, marker] of pulses.entries()) {
        const cycle = Math.floor(i / oneCycle);
        const frame = frames[i];
        expect(frame).toMatchObject({ trajectoryId: table.id, status: "OK", cycle, marker: i % oneCycle });
        expect(spec.markers![originalMarkers[frame.marker!]].tOffsetUs).toBe(marker.at);
        const due = startUs + BigInt(cycle * spec.periodUs + marker.at);
        expect(frame.tTrigger / 1000n).toBeGreaterThanOrEqual(due);
        expect(frame.tTrigger / 1000n - due).toBeLessThan(2_000n);
        const exposureUs = Number((frame.tExposure - frame.tTrigger) / 1000n);
        expect(exposureUs).toBeGreaterThanOrEqual(marker.rise - 10);
        expect(exposureUs).toBeLessThan(marker.width);
        expect(edges[eye].splice(0, 4)).toEqual(["pin 1", "strobe 0", "pin 0", "strobe 1"]);
      }
      expect(edges[eye]).toEqual([]);
    }
  } finally {
    controller?.release();
    sim.kill();
  }
});
