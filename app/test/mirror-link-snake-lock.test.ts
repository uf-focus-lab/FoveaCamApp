// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The snake's optical lock on a blinking LED, through the native raster stack.
// spec: docs/spec/application/mirror-link.md#optical-lock
import { afterEach, describe, expect, it } from "vitest";
import { lockTitle, OpticalLock, type LockFeedback } from "@modules/mirror-link/optical-lock";
import type { PhaseResult } from "@modules/mirror-link/optical-detector";
import { RASTER, rigScan, SnakeRig } from "./helpers/snake-rig";

const STRIDE_US = 7584;
let rig: SnakeRig | null = null;
const open = (...args: ConstructorParameters<typeof SnakeRig>) => rig = new SnakeRig(...args);
afterEach(() => { rig?.close(); rig = null; });

const title = ({ misaligned = null, fault = null, ...seen }: PhaseResult) =>
  lockTitle({ status: "Searching", offsetUs: 0, misaligned, fault, ...seen } satisfies LockFeedback, { strideUs: STRIDE_US, periodUs: 1_971_840 });
const scan = rigScan(), opens = scan.windows.map(w => w.tOffsetUs);

describe("snake lock on one LED blinking four times a row", () => {
  it("exposes the even batches, then the odd, all as long", () => {
    const row = [...Array(32).keys()];
    expect(scan.batches).toEqual([...row.map(k => 2 * k), ...row.map(k => 2 * k + 1)]);
    expect(opens).toEqual([...opens].sort((a, b) => a - b));
    expect(new Set(scan.windows.map(w => w.pulseUs)).size).toBe(1);
  });

  it("finds every frame's place and scores the whole stack four times a pass", async () => {
    const { last, scores } = await open(scan).watch(3);
    expect(last).toMatchObject({ frames: 192, lit: 192, matched: 1, fault: null });
    expect(last.spacingMs).toBeCloseTo(60.7, 1);
    expect(scores.length).toBeGreaterThanOrEqual(8);
    expect(scores.slice(-4).every(c => c !== null && c < .1)).toBe(true);
  });

  it.each([0, 120, 240, 360, 474])("reads %i us off as that share of the way to antiphase", async (offUs) => {
    const { last } = await open(scan, RASTER, offUs).watch(1.6);
    expect(Math.abs(last.misaligned! - offUs / 474)).toBeLessThan(.12);
  });

  // The rig's clocks: 3 to 5 us/s, or ppm, apart. A step takes a pass and a bit, 5 s.
  it.each([[0, 3, 31], [300, 3, 31], [-300, 5, 31], [470, 3, 31], [-150, -5, 31], [200, 10, 50], [-400, -10, 50]])(
    "from %i us off, clocks %i us/s apart, tracks within %i s, and never while misaligned", async (seedUs, driftPpm, withinS) => {
      const looks = await open(scan, { ...RASTER, driftPpm, noise: 8 }, seedUs).follow(new OpticalLock(STRIDE_US), 35);
      const locked = looks.findIndex(l => l.state === "Tracking");
      expect(locked).toBeGreaterThan(0);
      expect(looks[locked]!.s).toBeLessThan(withinS);
      expect(looks.at(-1)!.s).toBeGreaterThan(45);
      expect(looks.at(-1)!.state).toBe("Tracking");
      for (const l of looks) if (l.state === "Tracking") expect(Math.abs(l.errorUs)).toBeLessThan(Math.abs(driftPpm) > 5 ? 170 : 160);
    });

  it("finds no phase that lines the rows up where the mirror flies them at another pitch", async () => {
    const trace = await open(rigScan({}, 7656.25)).follow(new OpticalLock(STRIDE_US), 60);
    expect(trace.some(t => t.state === "Tracking")).toBe(false);
    expect(trace.at(-1)!.state).toBe("Out of range");
  });

  it("holds several LEDs blinking in step as it holds one", async () => {
    const leds = [-120, 0, 120].map(y => ({ x: 0, y, lead: 0 }));
    const looks = await open(scan, { ...RASTER, leds }, 100).follow(new OpticalLock(STRIDE_US), 20);
    expect(looks.at(-1)!.state).toBe("Tracking");
    for (const l of looks.slice(-8)) expect(Math.abs(l.errorUs)).toBeLessThan(150);
  });

  it("never locks on an LED always on", async () => {
    const trace = await open(scan, { ...RASTER, duty: 1 }).follow(new OpticalLock(STRIDE_US), 60);
    expect(trace.some(t => t.state === "Tracking")).toBe(false);
    expect(trace.at(-1)!.state).toBe("Out of range");
  });

  it("has a single batch to score while the stack expects them top to bottom", async () => {
    const byRow = scan.batches.map((_, k) => opens[scan.batches.indexOf(k)]!);
    const intervalsUs = byRow.map((us, k) => ((byRow[(k + 1) % 64]! - us) % scan.periodUs + scan.periodUs) % scan.periodUs);
    const { last, scores } = await open(scan, RASTER, 0, { intervalsUs }).watch(3);
    expect(scores.every(c => c === null)).toBe(true);
    expect(last.fault).toBe("small");
    expect(title(last)).toContain("under 2 px apart");
  });

  it("takes no sample, and says so, while the frames miss the pattern", async () => {
    const { last, scores } = await open(scan, RASTER, 0, { gapsUs: Array.from({ length: 64 }, (_, k) => k ? 58_000 : 90_000) }).watch(3);
    expect(scores).toEqual([]);
    expect(last.frames).toBeGreaterThan(170);
    expect(last.lit).toBe(last.frames);
    expect(last.matched).toBeLessThan(.1);
    expect(title(last)).toMatch(/^Only \d% of the gaps between frames \(60\.7 ms\)/);
  });

  it.each([
    ["dark", { ...RASTER, duty: 0 }, {}, "raise the scan gain"],
    ["room", { ...RASTER, duty: 0, room: 100, noise: 40 }, {}, "darken the room"],
    ["saturated", { ...RASTER, gain: 60 }, {}, "lower the scan gain"],
    ["clipped", RASTER, { zigzag_amp_y: 1.2 }, "lower the amplitude"],
    ["small", { ...RASTER, gain: 4 }, { zigzag_amp_y: .3 }, "raise the amplitude"],
  ] as const)("says why it finds nothing: %s", async (fault, emitter, profile, text) => {
    const { last, scores } = await open(rigScan(profile), emitter).watch(3);
    expect(scores.at(-1)).toBeNull();
    expect(last).toMatchObject({ fault, frames: 192 });
    expect(title(last)).toContain(text);
  });
});
