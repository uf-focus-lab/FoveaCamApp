// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { TargetPredictor } from "@modules/multi-fovea/planner/prediction";
import { runVisitPasses } from "@modules/multi-fovea/planner/rolling";
import { demoRig, demoTargets } from "@modules/multi-fovea/planner/simulation";
import { TargetRoster } from "@modules/multi-fovea/planner/targets";
import { RollingTracks } from "@modules/multi-fovea/planner/tracking";
import { previewExposure } from "@modules/multi-fovea/planner/associations";
import { Controller } from "@orchestrator/controller";
import { LoopMonitor } from "@modules/multi-fovea/planner/paths";
import { decodeVisitEvent, probeVisits } from "@orchestrator/visit-controller";

const simulator = process.env.FOVEA_VISIT_SIM ?? fileURLToPath(new URL("../../test/build/fovea-fw-sim", import.meta.url));

it.skipIf(!existsSync(simulator)).each([2, 4])("rolls two passes with a %i ms right object exposure and live ring reassignment", async rightMs => {
  const dir = await mkdtemp(join(tmpdir(), "visit-rolling-"));
  const file = join(dir, "events.jsonl");
  const sim = spawn(simulator, ["--loop-us", "20"], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: sim.stdout });
  const roster = new TargetRoster();
  const targets = demoTargets(true);
  const object = targets[0].program;
  if (object.kind !== "object") throw new Error("Expected the first demo target to be an object");
  object.rightExposureUs = rightMs * 1000;
  const split = rightMs !== 2;
  const objectPreviews = split ? ["A/L", "A/R"] : ["A/LR"];
  const roi = { x: 688, y: 508, width: 64, height: 64 };
  targets[1].location = { kind: "track", roi, aimOffset: { x: 0, y: 0 }, maxAgeUs: 150_000, maxSpeedRadS: 0.5 };
  roster.sync(targets);
  const journal = new VisitJournal({ source: "rolling" });
  const predictor = new TargetPredictor();
  let key = "";
  const tracks = new RollingTracks({
    size: { width: 1440, height: 1080 },
    arm(id) { key = id; }, disarm() {},
    toAngle: ({ x }) => ({ x: (x - 720) / 3200, y: 0 }),
  }, roster, predictor, journal);
  tracks.sync();
  let controller: Controller | undefined;
  try {
    const [announcement] = await once(lines, "line", { signal: AbortSignal.timeout(3000) });
    expect(announcement).toMatch(/^pty \/dev\/(tty|pts\/)/);
    controller = new Controller({
      path: announcement.slice(4), manufacturer: undefined, serialNumber: undefined, pnpId: undefined,
      locationId: undefined, productId: undefined, vendorId: undefined,
    });
    await controller.ready;
    await controller.enable();
    const link = controller.visitTransport();
    const unsubscribe = link.subscribe(packet => {
      const event = decodeVisitEvent(packet);
      if (event.kind !== "started") return;
      // Simulate a wide observation at each visit in the simulator's clock.
      const sample = (atUs: number) => tracks.observe({
        seq: event.visit, deviceTimestamp: BigInt(atUs) * 1000n,
        targets: [{ id: key, ok: true, bbox: { ...roi, x: roi.x + event.visit }, kernel: "kcf", updateMs: 0.1 }],
      }, { atUs, offsetNs: 0n });
      if (event.visit === 1) sample(event.atUs - 1_000);
      sample(event.atUs);
      if (event.visit === 2) {
        roster.update("B", roster.get("B")!.revision, { eyes: "R" });
        tracks.sync();
      }
    });
    // A stereo, B left then right, C right. The simulator scripts strobe delays from each trigger rise.
    const widths = { L: [2, 20, 2], R: [rightMs, 20, rightMs, 20, 20] };
    const arm = (eye: "L" | "R") => {
      const ms = widths[eye].shift();
      if (ms) sim.stdin.write(`strobe ${eye} ${eye === "L" ? 200 : 500} ${ms * 1000 + 1000}\n`);
    };
    arm("L");
    arm("R");
    lines.on("line", line => {
      if (line === "pin 20 1") arm("L");
      if (line === "pin 5 1") arm("R");
    });
    journal.start(file);
    const monitor = new LoopMonitor();
    const previews: string[] = [];
    const result = await runVisitPasses({
      link, roster, predictor, journal, passes: 2, toleranceUs: 5_000,
      onStarted: turn => monitor.start(turn),
      onMarker: (event, turn) => {
        const exposure = previewExposure(event, turn, 0n, 500);
        for (const eye of exposure?.eyes ?? []) monitor.expose(turn, eye, event.edges[eye]!);
        if (exposure) previews.push(exposure.id + "/" + exposure.eyes.join(""));
      },
      rig: { ...demoRig(), entryUs: 15_000, exitUs: 7_000, preparationUs: split ? 20_000 : 24_000 },
    });
    unsubscribe();
    await journal.stop();
    expect(result).toMatchObject({ planned: 6, skipped: 0, received: split ? 20 : 18 });
    expect(previews).toEqual([...objectPreviews, "B/L", "C/R", ...objectPreviews, "B/R", "C/R"]);
    const rows = (await readFile(file, "utf-8")).trim().split("\n").map(s => JSON.parse(s));
    const ofKind = (kind: string) => rows.filter(r => r.kind === kind);
    const planned = ofKind("planned");
    expect(rows.every((r, i) => r.runId === journal.runId && r.seq === i + 1)).toBe(true);
    expect(planned.map(({ target: t }) => [t.id, t.eyes, t.revision])).toEqual([
      ["A", "stereo", 1], ["B", "L", 1], ["C", "R", 1],
      ["A", "stereo", 1], ["B", "R", 2], ["C", "R", 1],
    ]);
    expect(ofKind("reserved").some(r => r.queued > 0)).toBe(true);
    const ring = ofKind("planned").filter(r => r.target.id === "B");
    expect(ring[1].estimate.velocity.x).toBeGreaterThan(0);
    expect(ofKind("wide-track").some(r =>
      "C:" + r.wideNs === ring[1].estimate.frameId && r.observations[0].id === "B")).toBe(true);
    expect(ofKind("finished").map(r => r.visit)).toEqual([1, 2, 3, 4, 5, 6]);
    const markers = ofKind("marker");
    expect(markers.map(r => Object.keys(r.edges).join(""))).toEqual(previews.map(preview => preview.split("/")[1]));
    if (ofKind("rolling")[0].directHandoff) {
      const splices = planned.filter(turn => turn.schedule.directHandoff);
      expect(splices.length).toBeGreaterThan(0);
      if (split) expect(splices.some(next => planned[next.visit - 2].target.id === "A")).toBe(true);
      for (const next of splices) {
        const previous = planned.find(turn => turn.visit === next.visit - 1)!;
        expect(next.schedule.startUs).toBe(previous.schedule.startUs + previous.motion.handoff.tOffsetUs);
        expect(next.schedule.startUs).toBeLessThan(previous.schedule.endUs);
        const marker = markers.findLast(event => event.visit === previous.visit);
        const last = previous.schedule.markers.at(-1)!;
        expect(previous.motion.handoff.tOffsetUs).toBe(last.tOffsetUs + last.pulseUs);
        const finished = ofKind("finished").find(event => event.visit === previous.visit);
        const started = ofKind("started").find(event => event.visit === next.visit);
        expect(marker.seq).toBeLessThan(finished.seq);
        expect(finished.seq).toBeLessThan(started.seq);
        expect(finished.pose).toEqual(started.pose);
      }
    }
    const loop = monitor.read()!;
    const origin = ofKind("planned")[0].schedule.startUs;
    expect(loop.periodUs).toBe(ofKind("planned")[3].schedule.startUs - origin);
    expect(loop.exposures.map(e => [e.id, e.eye, e.startUs, e.endUs])).toEqual(
      markers.filter(m => m.visit <= 3).flatMap(m => Object.keys(m.edges).map(eye =>
        [ofKind("planned")[m.visit - 1].target.id, eye, m.edges[eye].riseUs - origin, m.edges[eye].fallUs - origin])));
    for (const m of markers) {
      const plan = ofKind("planned")[m.visit - 1].schedule;
      expect(m.status).toBe(0);
      expect(m.triggerUs).toBeGreaterThanOrEqual(plan.startUs + plan.markers[m.marker].tOffsetUs);
      expect(m.triggerEndUs - m.triggerUs).toBeGreaterThanOrEqual(plan.markers[m.marker].pulseUs);
      for (const edge of Object.values(m.edges) as {riseUs:number;fallUs:number}[]) {
        expect(edge.riseUs).toBeGreaterThan(m.triggerUs);
        expect(edge.fallUs).toBeGreaterThan(edge.riseUs);
      }
    }
    if (split) {
      for (const visit of [1, 4]) {
        const [left, right] = markers.filter(m => m.visit === visit);
        expect(right.triggerUs).toBeGreaterThan(left.triggerEndUs);
        expect(right.triggerEndUs - right.triggerUs).toBeGreaterThan(left.triggerEndUs - left.triggerUs);
      }
    }
    expect(rows.at(-1)).toMatchObject({ kind: "end", status: "complete", droppedEvents: 0 });
    expect(await probeVisits(link)).toMatchObject({ closed: true, fault: 0, finished: 6,
      pose: ofKind("finished").at(-1).pose });
  } finally {
    controller?.release();
    sim.kill();
    lines.close();
    if (journal.active) await journal.stop("failed");
    await rm(dir, { recursive: true, force: true });
  }
});
