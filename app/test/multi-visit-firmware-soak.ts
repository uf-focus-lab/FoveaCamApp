// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
// From app/ with core and test/build/fovea-fw-sim built:
// ../node_modules/.bin/vitest run -c vitest.soak.config.ts test/multi-visit-firmware-soak.ts

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { demoRig, demoTargets } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { compileStaticTour } from "@modules/multi-fovea/planner/tour";
import { Controller, type TrajectoryFrameOutcome } from "@orchestrator/controller";

const simulator = fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));
const cameras = new Map([["16", "C"], ["20", "L"], ["5", "R"]]); // Board::camera Line3
it.skipIf(!existsSync(simulator))("plays the mixed tour through firmware 2.5 across the repeat seam", async () => {
  const roster = new TargetRoster();
  for (const target of demoTargets(true)) {
    if (target.program.kind !== "object") target.program.autoTiming = true;
    roster.add(target);
  }
  const { spec, labels, visits } = compileStaticTour(roster, { ...demoRig(), triggerDelayUs: 5350 });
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
    expect(controller.terminalTrajectoryCapable).toBe(true);
    await controller.enable();
    const table = await controller.uploadTrajectory(spec);
    const frames: TrajectoryFrameOutcome[] = [];
    table.onFrame(f => frames.push(f));

    const pulses = expected.flatMap(m => m.eyes.map(eye => ({ eye, width: m.width, rise: m.rise })));
    const edges: string[] = [];
    const armNext = (eye: string) => {
      const pulse = pulses.find(p => p.eye === eye);
      if (pulse) sim.stdin.write(`strobe ${eye} ${pulse.rise} ${pulse.width + 1_000}\n`);
    };
    armNext("L");
    armNext("R");
    lines.on("line", line => {
      if (line.startsWith("strobe ")) edges.push(line);
      if (!line.startsWith("pin ")) return;
      const [, pin, level] = line.split(" ");
      const eye = cameras.get(pin);
      if (!eye) return;
      edges.push(`trigger ${eye} ${level}`);
      if (level === "1") {
        pulses.shift();
        armNext(eye);
      }
    });

    const startUs = await controller.readTimestamp() + 30_000n;
    await table.start(startUs * 1000n, 2);
    await expect.poll(() => frames.length, { timeout: 3000 }).toBe(expected.length + 1);
    await table.dispose();
    const markers = frames.filter(f => f.marker != null);
    expect(frames.find(f => f.marker == null)).toMatchObject({ status: "ENDED", cycle: 2 });
    expect(markers).toHaveLength(expected.length);
    for (const [i, marker] of expected.entries()) {
      const f = markers[i];
      const cycle = Math.floor(i / pass.length);
      expect(f).toMatchObject({ trajectoryId: table.id, status: "OK", cycle, marker: i % pass.length });
      expect(labels[f.marker!].targetId).toBe(marker.target);
      const due = startUs + BigInt(cycle * spec.periodUs + marker.at);
      expect(f.tTrigger / 1000n).toBeGreaterThanOrEqual(due);
      expect(f.tTrigger / 1000n - due).toBeLessThan(2_000n);
      const exposureUs = Number((f.tExposure - f.tTrigger) / 1000n);
      expect(exposureUs).toBeGreaterThanOrEqual(marker.rise - 10);
      expect(exposureUs).toBeLessThan(marker.width);
      expect(edges.splice(0, marker.eyes.length * 4)).toEqual([
        ...marker.eyes.map(eye => `trigger ${eye} 1`),
        ...marker.eyes.map(eye => `strobe ${eye} 0`),
        ...marker.eyes.map(eye => `trigger ${eye} 0`),
        ...marker.eyes.map(eye => `strobe ${eye} 1`),
      ]);
    }
    expect(edges).toEqual([]);
  } finally {
    controller?.release();
    sim.kill();
  }
});
