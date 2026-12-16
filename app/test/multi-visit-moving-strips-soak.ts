// Copyright (c) 2026 Yuxuan Zhang. MIT license.
// Run from app with a built test/build/fovea-fw-sim and native core:
// ../node_modules/.bin/vitest run -c vitest.soak.config.ts test/multi-visit-moving-strips-soak.ts
// Set FOVEA_STRIP_LONG=1 for 5s synthetic, full recorded-motion, and 60s
// fixed-tour windows. FOVEA_STRIP_PACED=1 advances the firmware clock at wall
// speed; the default fixed ticks deliberately trade wall time for scheduling
// determinism. FOVEA_STRIP_LOG_DIR writes actual marker timestamps, per-bin
// counts, and BEGIN→QUEUE times in both host and firmware clock domains.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { Protocol } from "core/Controller";
import { firmwareSimulator } from "./helpers/simulator";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { runVisitPasses } from "@modules/multi-fovea/planner/rolling";
import { Controller } from "@orchestrator/controller";
import { pingControllerOffset } from "@orchestrator/time-align";
import { decodeVisitEvent } from "@orchestrator/visit-controller";
import { capturedStripScene, fixedTwentyHertzScene, movingStripRig, syntheticStripScene } from "./helpers/moving-strip-scenes";
import { stripReplay } from "./helpers/moving-strip-replay";

const long = process.env.FOVEA_STRIP_LONG === "1";
const simulator = firmwareSimulator();
const trace = process.env.FOVEA_STRIP_TRACE;

it.each(["straight", "rotation", "reversal", "fast", "recorded", "fixed", "fixed-cold"] as const)(
  "runs the %s two-eye wide-driven tour through production rolling and native firmware",
  async mode => {
    const fixed = mode === "fixed" || mode === "fixed-cold";
    const cold = mode === "fixed-cold";
    const scene = mode === "recorded" ? capturedStripScene(trace)
      : fixed ? fixedTwentyHertzScene() : syntheticStripScene(mode, long ? 6_000_000 : 2_400_000);
    const tick = process.env.FOVEA_STRIP_TICK_US ?? "40";
    const paced = process.env.FOVEA_STRIP_PACED === "1";
    const simulatorOptions = paced
      ? ["--paced-tick-us", tick] : ["--loop-us", "20", "--fixed-tick-us", tick];
    const sim = spawn(simulator, simulatorOptions, { stdio: ["pipe", "pipe", "inherit"] });
    const lines = createInterface({ input: sim.stdout });
    const mcuBegins = new Map<number, number>();
    const mcuQueues = new Map<number, number>();
    lines.on("line", line => {
      const wire = /^visit-wire (10|14) (\d+) (\d+)$/.exec(line);
      if (!wire) return;
      (wire[1] === "10" ? mcuBegins : mcuQueues).set(Number(wire[2]), Number(wire[3]));
    });
    let controller: Controller | undefined;
    try {
      const [announcement] = await once(lines, "line", { signal: AbortSignal.timeout(3000) });
      expect(announcement).toMatch(/^pty \/dev\/(tty|pts\/)/);
      controller = new Controller({
        path: announcement.slice(4), manufacturer: undefined, serialNumber: undefined,
        pnpId: undefined, locationId: undefined, productId: undefined, vendorId: undefined,
      });
      await controller.ready;
      await controller.enable();
      if (paced) {
        const clock = await pingControllerOffset(() => controller!.readTimestamp());
        controller.setClockOffsetNs(clock.offsetNs);
      }
      const originUs = Number(await controller.readTimestamp());
      const device = controller.visitTransport();
      const { roster, predictor, feed } = stripReplay(scene, originUs);
      const pulseUs = mode === "fast" || fixed ? 10_000 : 20_000;
      const rig = movingStripRig(mode === "fixed" ? 8_000 : 20_000);
      const rearmCameras = fixed ? async () => {
        const budget = { ...rig.cameras.L, overlap: true, readoutUs: 8_250, guardUs: 4_500, timedUs: pulseUs };
        return { L: budget, R: { ...budget } };
      } : undefined;
      for (const eye of ["L", "R"]) sim.stdin.write(`strobe ${eye} 100 ${pulseUs + 100}\n`);
      const events = new Map<string, number[]>();
      const plans = new Set<number>();
      const deadlineEvents: Record<string, unknown>[] = [];
      const journal = new class extends VisitJournal {
        override event<T extends Parameters<VisitJournal["event"]>[0]>(event: T) {
          if (event.kind === "upload-retry" || event.kind === "upload-budget")
            deadlineEvents.push({ ...event });
          super.event(event);
        }
      }({ source: "rolling" });
      const failures: string[] = [];
      let estimatedUs = originUs;
      let dataBytes = 0, pathReuses = 0;
      const uploads = new Map<number, { host: number; reused: boolean }>();
      const uploadDurations = { full: { host: [] as number[], mcu: [] as number[] },
        reused: { host: [] as number[], mcu: [] as number[] } };
      const queuedUploads = new Map<number, boolean>();
      const stop = new AbortController();
      let reachedEnd = false;
      let runError: unknown;
      const windowUs = fixed ? 60_000_000 : mode === "recorded" ? scene.spanUs : 5_000_000;
      const timeout = AbortSignal.timeout(long ? 190_000 : cold ? 35_000 : 10_000);
      const result = await runVisitPasses({
        link: { bias: device.bias, dv: device.dv,
          async send(packet) {
            const request = new DataView(packet);
            const op = request.getUint8(0);
            const visit = packet.byteLength >= 9 ? request.getUint32(5, true) : 0;
            const sent = performance.now();
            if (op === 10) uploads.set(visit, { host: sent, reused: false });
            if (op === 11) dataBytes += packet.byteLength;
            if (op === 17) {
              pathReuses++;
              const upload = uploads.get(visit);
              if (upload) upload.reused = true;
            }
            const response = await device.send(packet);
            if (op === 9 || (op >= 13 && op <= 16)) {
              const { nowUs: now } = Protocol.Visit.parseStatus(response, op);
              feed(now);
              estimatedUs = Math.max(estimatedUs, now);
              const upload = uploads.get(visit);
              if (upload && op === 14) {
                const time = uploadDurations[upload.reused ? "reused" : "full"];
                time.host.push(performance.now() - upload.host);
                queuedUploads.set(visit, upload.reused);
                uploads.delete(visit);
              }
            }
            return response;
          },
          estimatedNowUs: paced ? () => {
            const now = Math.max(estimatedUs, device.estimatedNowUs?.() ?? estimatedUs);
            feed(now);
            return now;
          } : fixed ? () => estimatedUs : undefined,
          subscribe(listener) {
            return device.subscribe(packet => {
              const { atUs } = decodeVisitEvent(packet);
              feed(atUs);
              estimatedUs = Math.max(estimatedUs, atUs);
              listener(packet);
            });
          },
        },
        rig, roster, predictor, journal, rearmCameras, passes: long ? 2000 : cold ? 120 : fixed ? 30 : 12, toleranceUs: 500,
        signal: AbortSignal.any([stop.signal, timeout]),
        onStarted(turn) { plans.add(turn.visit); },
        onSkipped(turn) { failures.push(turn.reason); },
        onMarker(event, turn) {
          if (long && event.triggerUs >= originUs + windowUs) {
            reachedEnd = true;
            stop.abort();
            return;
          }
          if (event.status || !event.edges.L || !event.edges.R) return;
          const id = turn.target.id.split("-")[0];
          const list = events.get(id) ?? [];
          list.push(event.triggerUs);
          events.set(id, list);
        },
      }).catch(error => {
        if (!reachedEnd || !stop.signal.aborted || error?.name !== "AbortError") {
          runError = error;
          return { error: String(error) };
        }
        return { stoppedAtWindow: true };
      });
      const gapRate = (times: number[]) => ({
        rate: (times.length - 1) * 1e6 / (times.at(-1)! - times[0]),
        maxGapMs: Math.max(...times.slice(1).map((time, index) => time - times[index])) / 1_000,
      });
      const measured = Object.fromEntries([...events].map(([id, times]) => [id, {
        pairs: times.length,
        ...gapRate(times),
        ...(long ? {
          boundaryMs: [(times[0] - originUs) / 1000, (originUs + windowUs - times.at(-1)!) / 1000],
          fiveSecondBins: Array.from({ length: Math.ceil(windowUs / 5_000_000) }, (_, bin) =>
            times.filter(t => t >= originUs + bin * 5_000_000 && t < originUs + (bin + 1) * 5_000_000).length),
        } : {}),
        ...(cold ? { firstTen: gapRate(times.slice(0, 10)), lastTen: gapRate(times.slice(-10)) } : {}),
      }]));
      for (const [visit, reused] of queuedUploads) {
        const begin = mcuBegins.get(visit), queue = mcuQueues.get(visit);
        if (begin !== undefined && queue !== undefined)
          uploadDurations[reused ? "reused" : "full"].mcu.push((queue - begin) / 1000);
      }
      const timing = (numbers: number[]) => {
        const sorted = numbers.toSorted((a, b) => a - b);
        return [sorted.length, sorted[Math.floor(sorted.length / 2)], sorted[Math.floor(sorted.length * .95)], sorted.at(-1)];
      };
      const uploadRetries = deadlineEvents.filter(e => e.kind === "upload-retry").length;
      console.log(mode, measured, result, failures, JSON.stringify({ dataBytes, pathReuses, uploadRetries,
        windowUs: long ? windowUs : undefined,
        uploadMsCountMedianP95Max: Object.fromEntries(Object.entries(uploadDurations).map(([method, value]) =>
          [method, { host: timing(value.host), mcu: timing(value.mcu) }])) }));
      const logDir = process.env.FOVEA_STRIP_LOG_DIR;
      if (logDir) {
        mkdirSync(logDir, { recursive: true });
        writeFileSync(join(logDir, mode + "-events.json"), JSON.stringify({
          measured, originUs, windowUs: long ? windowUs : undefined, dataBytes, pathReuses,
          events: Object.fromEntries(events), uploadDurations, failures, result, deadlineEvents,
        }));
      }
      if (runError) throw runError;
      expect(events.size).toBe(scene.targets.length);
      for (const times of events.values()) expect(times.length).toBeGreaterThanOrEqual(8);
      if (!long) expect([...events.values()].flat().length).toBe(plans.size);
      else expect(reachedEnd).toBe(true);
      if (long && mode === "recorded") {
        for (const target of Object.values(measured)) {
          expect(target.pairs / (windowUs / 1e6)).toBeGreaterThanOrEqual(8);
          expect(target.maxGapMs).toBeLessThanOrEqual(240);
        }
      }
      if (mode === "fixed") {
        expect(failures).toEqual([]);
        for (const target of Object.values(measured)) {
          if (long) {
            expect(target.pairs).toBeGreaterThanOrEqual(1140);
            expect(target.fiveSecondBins?.slice(2)).toEqual(Array(10).fill(100));
          } else {
            expect(target.pairs).toBe(30);
            expect(target.maxGapMs).toBeLessThanOrEqual(50.1);
          }
        }
      }
      if (cold) {
        for (const times of events.values()) {
          expect(times.length).toBeGreaterThanOrEqual(110);
          const last = times.slice(-20);
          const gaps = last.slice(1).map((time, index) => time - last[index]).sort((a, b) => a - b);
          expect(gaps[Math.floor(gaps.length / 2)]).toBeLessThanOrEqual(50_100);
          expect(gapRate(last).maxGapMs).toBeLessThanOrEqual(120);
        }
      }
    } finally {
      controller?.release();
      sim.kill();
    }
  }, long ? 200_000 : 45_000);
