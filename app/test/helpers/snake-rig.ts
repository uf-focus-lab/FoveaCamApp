// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A fovea sweeping one blinking LED with the 256-row, 4-per-batch snake, its
// exposures stacked by the native brick and read by the lock's own detector.
// Not modelled: jitter of the mirror or the stamps, dropped frames, the
// exposures' slot labels (the brick runs unlinked, on their cadence), and the
// windows a step skips while the scan is exposed anew.
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { Graph, Pipe, Testing, __origin__ } from "core";
import { makeMat } from "@lib/mat";
import { createPhaseKernel, type PhaseResult } from "@modules/mirror-link/optical-detector";
import { phaseSamplingPlan, type OpticalLock } from "@modules/mirror-link/optical-lock";
import { mirrorLink } from "@modules/mirror-link/contract";
import { appliedScan, eyeScanPlan, nominalTiming, scanOffsetAt, type AppliedScan } from "@modules/mirror-link/scan-program";

const require = createRequire(import.meta.url);
const reader = require(join(dirname(__origin__), `${basename(__origin__, ".node")}-shm-reader.node`)) as {
  open(name: string): object;
  readInto(handle: object, destination: Uint8Array, lastSeq: bigint): { seq: bigint } | { closed: true } | null;
  close(handle: object): void;
};

const WIDTH = 720, HEIGHT = 1080, STEP_US = 20;
/** Pixels per degree down the picture; across, half of it keeps the frames small. */
const PX_PER_DEG = 500, SPOT_PX = { x: 5, y: 5 };
const DEG = Math.PI / 180;
/** The rows the planner draws for this profile on the rig's mirrors, at 0.55°. */
const ROW_US = 2303;

export type Emitter = {
  /** One on and off, the LED on for `duty` of it. */
  periodUs: number; duty: number;
  /** Its clock against the camera's. */
  driftPpm: number;
  /** How bright one stroke draws it: twice 7 is just below full scale. */
  gain?: number;
  /** Light of the room, over the whole view; `noise` the spread of a pixel. */
  room?: number; noise?: number;
  /** Where each LED is in the picture (px), and its blink's lead (cycles). */
  leds: { x: number; y: number; lead: number }[];
};
/** The lock after a score: seconds since the start, and the phase error (µs) it flies on with. */
export type Look = { s: number; state: string; misaligned: number | null; fault: string | null; errorUs: number };
export const RASTER: Emitter = { periodUs: 1896, duty: .5, driftPpm: 0, leds: [{ x: 0, y: 0, lead: 0 }] };

/** The rig's profile as its planner draws it: the mirror holds a row's line
 *  well past both ends of it, the first one from the flyback on. */
export function rigScan(profile: Partial<typeof mirrorLink.state.scan_profiles.L> = {}, strideUs = 7584): AppliedScan {
  const plan = eyeScanPlan({
    ...mirrorLink.state.scan_profiles.L, scan_mode: "zigzag", zigzag_rows: 256, zigzag_batch_rows: 4,
    zigzag_row_duration_us: 5120, zigzag_row_blank_us: 2464, zigzag_flyback_blank_us: 30_336,
    zigzag_amp_x: .55, zigzag_amp_y: .55, ...profile,
  });
  const nominal = nominalTiming(plan);
  const sweeps = nominal.sweeps.map((s, k) => {
    const early = k ? 174 : 14_790;
    return { startUs: k * strideUs - early, lengthUs: 3126 + early };
  });
  return appliedScan(plan, { ...nominal, rowUs: ROW_US, turnUs: strideUs - ROW_US, sweeps }, 8116);
}

/** Mulberry32: the same noise on every run. */
export const noise = (seed: number) => () => {
  seed = seed + 0x6d2b79f5 | 0;
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
};

export class SnakeRig {
  private readonly source = `test/snake-lock/${++rigs}/source`;
  private readonly pipe = `test/snake-lock/${rigs}/stack`;
  private readonly connection: ReturnType<typeof Pipe.connect>;
  private readonly handle: object;
  private readonly picture = new Uint8Array(WIDTH * HEIGHT * 4);
  private readonly kernel;
  private seq = 0n;
  private readonly random = noise(1);
  /** Exposures taken so far, and the scan's phase anchor (µs). */
  private taken = 0;
  offsetUs = 0;

  /** On phase, the anchor sits `seedUs` off its start. `intervalsUs` and `gapsUs` stand in for the ones as drawn. */
  constructor(readonly scan: AppliedScan, private readonly emitter: Emitter = RASTER, private readonly seedUs = 0,
    { intervalsUs, gapsUs }: { intervalsUs?: number[]; gapsUs?: number[] } = {}) {
    const { windows, periodUs } = scan;
    const intervalsNs = (intervalsUs ?? windows.map((w, i) => (windows[i + 1]?.tOffsetUs ?? windows[0]!.tOffsetUs + periodUs) - w.tOffsetUs))
      .map(us => BigInt(Math.round(us)) * 1000n);
    Graph.apply(this.source, { nodes: { [this.source]: { kind: "test-source", params: {} } } } as never);
    const output = { width: WIDTH, height: HEIGHT, stride: WIDTH * 4, bytesPerFrame: this.picture.length, channels: 4, pixelFormat: "RGBA8", dtype: "U8" } as const;
    Graph.apply(this.pipe, { nodes: { [this.pipe]: { kind: "raster-stack", inputs: [this.source], output, expose: { ringDepth: 4 },
      params: { intervalsNs, pulseWidthsUs: windows.map(w => w.pulseUs), batches: scan.batches, ambient: true } } } });
    this.connection = Pipe.connect(this.pipe);
    this.handle = reader.open(this.connection.shmName);
    this.kernel = createPhaseKernel({ ...phaseSamplingPlan(scan)!, ...(gapsUs && { gapsUs }) });
  }

  /** The next exposure, through the stack and the detector. */
  async expose(): Promise<{ us: number; result: PhaseResult | null }> {
    const { windows, periodUs } = this.scan;
    const slot = this.taken % windows.length, w = windows[slot]!;
    const openUs = 1e6 + Math.floor(this.taken / windows.length) * periodUs + w.tOffsetUs;
    const us = openUs + w.pulseUs + this.offsetUs;
    this.taken++;
    // The camera stamps the close. Unlinked, the brick names exposures by their opens' cadence.
    Testing.pushFrame(this.source, { buffer: this.render(w.tOffsetUs, openUs, w.pulseUs), width: WIDTH, height: HEIGHT,
      originX: 0, originY: 0, deviceTimestamp: BigInt(Math.round(openUs)) * 1000n });
    for (;;) {
      const read = reader.readInto(this.handle, this.picture, this.seq);
      if (read && !("closed" in read)) { this.seq = read.seq; break; }
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    const out = await this.kernel.process({ L: { seq: Number(this.seq), deviceTimestamp: us * 1000, mat: makeMat(this.picture, [HEIGHT, WIDTH], 4) } });
    return { us, result: out ? out.values as PhaseResult : null };
  }

  private render(tOffsetUs: number, openUs: number, pulseUs: number): Uint8Array {
    const { periodUs, duty, driftPpm, leds, gain = 7, room = 0, noise = 0 } = this.emitter;
    const rows = new Map<number, Float32Array>();
    for (let t = 0; t < pulseUs; t += STEP_US) {
      // The moved anchor moves the mirror and its exposures together.
      const at = openUs + t + this.offsetUs - this.seedUs;
      // Half a row and a quarter cycle in: on phase, a row reads the same both ways.
      const cycle = ((at * (1 + driftPpm / 1e6) - 1e6 - ROW_US / 2) / periodUs + duty / 2) % 1;
      const lit = leds.filter(led => (cycle + led.lead + 2) % 1 < duty);
      if (!lit.length) continue;
      const o = scanOffsetAt(this.scan, tOffsetUs + t);
      for (const led of lit) {
        const y = Math.round((HEIGHT / 2 + led.y + o.y / DEG * PX_PER_DEG) * 4) / 4;
        let line = rows.get(y);
        if (!line) rows.set(y, line = new Float32Array(WIDTH));
        const x = WIDTH / 2 + led.x + o.x / DEG * PX_PER_DEG / 2;
        for (let i = Math.max(0, Math.ceil(x - 15)); i <= Math.min(WIDTH - 1, x + 15); i++)
          line[i]! += Math.exp(-(((i - x) / SPOT_PX.x) ** 2) / 2);
      }
    }
    const light = new Float32Array(WIDTH * HEIGHT);
    let top = HEIGHT, bottom = 0;
    for (const [y, line] of rows)
      for (let j = Math.max(0, Math.ceil(y - 15)); j <= Math.min(HEIGHT - 1, y + 15); j++) {
        const g = Math.exp(-(((j - y) / SPOT_PX.y) ** 2) / 2);
        top = Math.min(top, j); bottom = Math.max(bottom, j);
        for (let i = 0; i < WIDTH; i++) light[j * WIDTH + i]! += g * line[i]!;
      }
    const out = new Uint8Array(WIDTH * HEIGHT * 4).fill(8);
    if (room || noise) for (let i = 0; i < out.length; i += 4) {
      const v = 8 + room + noise * (this.random() - .5);
      light[i / 4]! += (v - 8) / gain;
    }
    if (room || noise) { top = 0; bottom = HEIGHT - 1; }
    for (let i = top * WIDTH; i < (bottom + 1) * WIDTH; i++) {
      const v = Math.min(255, 8 + light[i]! * gain);
      out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = v;
    }
    return out;
  }

  close() {
    reader.close(this.handle);
    Pipe.disconnect(this.pipe, this.connection.epoch);
    Graph.apply(this.pipe, {});
    Graph.apply(this.source, {});
  }

  /** The last result of `passes` over the rows, and every score in them. */
  async watch(passes: number) {
    let last: PhaseResult | null = null;
    const scores: (number | null)[] = [];
    for (let i = 0; i < passes * this.scan.windows.length; i++) {
      const { result } = await this.expose();
      if (result) last = { ...last, ...result };
      if (result?.misaligned !== undefined) scores.push(result.misaligned);
    }
    return { last: last!, scores };
  }

  /** The phase error at `us`, to the nearest phase that lines the rows up: one every half blink. */
  private errorUs(us: number) {
    const half = this.emitter.periodUs / 2;
    const error = this.offsetUs - this.seedUs + (us - 1e6) * this.emitter.driftPpm / 1e6;
    return error - Math.round(error / half) * half;
  }

  /** Closes the loop as the session does, each step from a whole pass at the
   *  offset flown, for `steps` scores. */
  async follow(lock: OpticalLock, steps: number): Promise<Look[]> {
    const { windows, periodUs } = this.scan, trace: Look[] = [];
    const passUs = periodUs + Math.max(...windows.map(w => w.pulseUs));
    // Unlinked, the brick names its first pass only from the flyback on.
    let freshUs = 1e6 + 2 * passUs;
    while (trace.length < steps) {
      const { us, result } = await this.expose();
      if (result?.misaligned === undefined || us < freshUs) continue;
      const delta = lock.observe(result.misaligned);
      this.offsetUs += delta / 1000;
      trace.push({ s: us / 1e6 - 1, state: lock.state, misaligned: result.misaligned, fault: result.fault ?? null,
        errorUs: this.errorUs(us) });
      if (delta) freshUs = us + passUs;
    }
    return trace;
  }
}
let rigs = 0;
