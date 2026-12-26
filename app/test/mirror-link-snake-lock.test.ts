// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The snake's optical lock on a blinking LED, through the native raster stack.
// spec: docs/spec/application/mirror-link.md#optical-lock
import { afterEach, describe, expect, it } from "vitest";
import { lockTitle, OpticalLock, type LockFeedback } from "@modules/mirror-link/optical-lock";
import type { PhaseResult } from "@modules/mirror-link/optical-detector";
import { RASTER, rigScan, SnakeRig } from "./helpers/snake-rig";

const ROW_US = 5120, STRIDE_US = 7584;
let rig: SnakeRig | null = null;
const open = (...args: ConstructorParameters<typeof SnakeRig>) => rig = new SnakeRig(...args);
afterEach(() => { rig?.close(); rig = null; });

const title = ({ cost = null, fault = null, ...seen }: PhaseResult) =>
  lockTitle({ status: "Searching", offsetUs: 0, driftUs: 0, best: cost, cost, fault, ...seen } satisfies LockFeedback, { strideUs: STRIDE_US, periodUs: 1_971_840 });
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
    expect(scores.slice(-4).every(c => c !== null && c < -2)).toBe(true);
  });

  it.each([[0, 0], [150, 0], [-200, 0], [100, 5], [-100, -5]])("locks from %i µs off, clocks %i ppm apart", async (seedUs, driftPpm) => {
    const trace = await open(scan, { ...RASTER, driftPpm }, seedUs).follow(new OpticalLock(ROW_US), 45);
    const locked = trace.findIndex(t => t.state === "Tracking");
    expect(locked).toBeGreaterThan(0);
    expect(locked).toBeLessThan(30);
    expect(trace.slice(locked).every(t => t.state === "Tracking")).toBe(true);
    for (const t of trace.slice(-12)) expect(Math.abs(t.errorUs)).toBeLessThan(RASTER.periodUs / 10);
  });

  it("finds no phase that lines the rows up where the mirror flies them at another pitch", async () => {
    const trace = await open(rigScan({}, 7656.25)).follow(new OpticalLock(ROW_US), 60);
    expect(trace.some(t => t.state === "Tracking")).toBe(false);
    expect(trace.at(-1)!.state).toBe("Out of range");
  });

  it.each([
    ["blinking in step", [-120, 0, 120].map(y => ({ x: 0, y, lead: 0 }))],
    ["blinking in turn", [-90, -30, 30, 90].map((y, k) => ({ x: 0, y, lead: k % 2 / 2 }))],
  ])("holds several LEDs %s as it holds one", async (_, leds) => {
    const trace = await open(scan, { ...RASTER, leds }, 100).follow(new OpticalLock(ROW_US), 45);
    expect(trace.at(-1)!.state).toBe("Tracking");
    for (const t of trace.slice(-12)) expect(Math.abs(t.errorUs)).toBeLessThan(RASTER.periodUs / 10);
  });

  it("never locks on an LED always on", async () => {
    const trace = await open(scan, { ...RASTER, duty: 1 }).follow(new OpticalLock(ROW_US), 60);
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
    ["dark", { ...RASTER, duty: 0 }, {}, "No light"],
    ["clipped", RASTER, { zigzag_amp_y: 1.2 }, "lower the amplitude"],
    ["small", RASTER, { zigzag_amp_y: .3 }, "raise the amplitude"],
  ] as const)("says why it finds nothing: %s", async (fault, emitter, profile, text) => {
    const { last, scores } = await open(rigScan(profile), emitter).watch(3);
    expect(scores.at(-1)).toBeNull();
    expect(last).toMatchObject({ fault, frames: 192 });
    expect(title(last)).toContain(text);
  });
});
