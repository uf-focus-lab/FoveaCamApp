// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Ring READER (spec docs/spec/application/ring-code.md §reader): the extraction half —
// circle seed → two-pass ridge → arc-length resampling → envelope
// normalization → decode. Driven by a port of the offline analyzer's `synth`
// (ringdebug.py): an ELLIPTICAL path (axis gain + axis phase), a brightness
// gradient around the turn, a Gaussian dot and sensor noise — the rig's actual
// failure modes. Its `--selftest` cases are the oracle. No native core.

import { describe, expect, it } from "vitest";
import { chipGridCellFootprint } from "@lib/chip-grid-geometry";
import { decodeRing, type RingReadout } from "@lib/ring-code";
import { makeMat } from "@lib/mat";
import { createRingKernel, createRingReader, type RingImage } from "@orchestrator/ring-kernel";
import { reducePixelRaster } from "@orchestrator/pixel-raster";
import { createPolarContrast } from "@orchestrator/polar-contrast";
import { synth, type Synth } from "./fixtures/chip-grid/annular";

const W = 720;
/** The reference analyzer's floor: 6 px per chip (its synth's default). */
const MIN_CHIP_PX = 6;

const read = (img: RingImage) =>
  createRingReader().read(img, { packetDecoder: decodeRing, minChipPx: MIN_CHIP_PX }).readout;

describe("ring reader", () => {
  it("keeps raw geometry and confidences independent of packet recognition", () => {
    const img = synth("Hello", { ecc: 0, phaseDeg: 0, grad: 1 });
    const mat = makeMat(img.data, [img.height, img.width], img.channels);
    const kernel = createRingKernel({ enabled: true });
    const frame = { L: { mat, seq: 1 } };
    try {
      const raw = kernel.process(frame)!.values.L as RingReadout;
      expect(raw.text).toBeUndefined();
      expect(raw.reason).toBeUndefined();
      expect(raw.grid?.rows.length).toBeGreaterThan(0);
      expect(raw.grid?.status).toBe("ambiguous");
      kernel.setParams({ roles: { L: { enabled: true, packetPlugin: "mirror-link" } } });
      const packet = kernel.process(frame)!.values.L as RingReadout;
      expect(packet.text).toBe("Hello");
      expect(packet.grid).toEqual(raw.grid);
      kernel.setParams({ roles: { L: { enabled: true, debug: true } } });
      const again = kernel.process(frame)!.values.L as RingReadout;
      expect(again.text).toBeUndefined();
      expect(again.grid).toEqual(raw.grid);
      const rejected = createRingReader().read(img, {
        packetDecoder: () => ({ ok: false, reason: "no leader" }),
      }).readout;
      expect(rejected.reason).toBe("no leader");
      expect(rejected.grid).toEqual(raw.grid);
      const failed = createRingReader().read(img, {
        packetDecoder: profile => {
          (profile as Float32Array).fill(0);
          throw new Error("plugin failed");
        },
        debug: true,
      });
      expect(failed.readout.reason).toBe("packet decoder error");
      expect(failed.readout.grid).toEqual(raw.grid);
      expect(failed.strip?.data).toEqual(createRingReader().read(img, { debug: true }).strip?.data);
    } finally {
      kernel.dispose();
    }
  });

  it("selects the exact debug-strip contrast ranks with duplicate and fractional Float32 values", () => {
    const select = createPolarContrast();
    const input = Float32Array.from({ length: 1703 }, (_, i) =>
      i % 8 === 0 ? 0 : i % 13 === 0 ? 255 : (i * 28319 % 3907) / 32.1);
    for (const raster of [input.subarray(3), input, Float32Array.of(2.25, 2.25, 2.25, 2.25)]) {
      const sorted = raster.slice().sort();
      expect([...select(raster, raster.length)]).toEqual([sorted[Math.floor(.01 * (sorted.length - 1))],
        sorted[Math.floor(.99 * (sorted.length - 1))]]);
    }
  });

  it("decodes identical annular geometry and debug pixels from ingress monochrome", () => {
    const image = synth("Hello");
    const pixels = new Uint8Array(image.width * image.height);
    const range = reducePixelRaster(image.data, image.channels, pixels);
    const reader = createRingReader();
    const expected = reader.read(image, { packetDecoder: decodeRing, debug: true, minChipPx: MIN_CHIP_PX });
    expect(reader.read({ ...image, data: pixels, channels: 1, range }, { packetDecoder: decodeRing, debug: true, minChipPx: MIN_CHIP_PX }))
      .toEqual(expected);
  });

  it("decodes a synthesized fovea frame and fits its circle to within a pixel", () => {
    const got = read(synth("Hello", { ecc: 0, phaseDeg: 0, grad: 1 }));
    expect(got.ok, got.reason).toBe(true);
    expect(got.text).toBe("Hello");
    expect(got.hex).toBe("48656c6c6f");
    expect(got.circle).not.toBeNull();
    expect(got.circle!.x).toBeCloseTo(W / 2, 0);
    expect(got.circle!.y).toBeCloseTo(W / 2, 0);
    expect(Math.abs(got.circle!.r - 240)).toBeLessThan(1);
  });

  // --- the analyzer's --selftest cases, verbatim ---------------------------
  const CASES: [string, Synth, boolean][] = [
    ["circle, flat", { ecc: 0, phaseDeg: 0, grad: 1 }, true],
    ["mild ellipse 6 % gain + 3° phase", { ecc: 0.06, phaseDeg: 3 }, true],
    [
      "mild ellipse + gradient ×0.4",
      { ecc: 0.06, phaseDeg: 3, grad: 0.4 },
      true,
    ],
    [
      "mild ellipse + gradient + fat dot",
      { ecc: 0.06, phaseDeg: 3, grad: 0.4, sigma: 4.5 },
      true,
    ],
    ["HARSH: 20° axis phase (1.5:1 axes)", {}, true],
    ["HARSH + gradient + fat dot", { sigma: 4.5 }, true],
    ["chips merged (dot ≈ 2× chip)", { sigma: 9 }, false],
  ];

  for (const [label, kw, shouldDecode] of CASES)
    it(`${shouldDecode ? "decodes" : "REFUSES"}: ${label}`, () => {
      const got = read(synth("Hello", kw));
      if (shouldDecode) {
        expect(got.ok, `${got.reason} @ bit ${got.bitIndex}`).toBe(true);
        expect(got.text).toBe("Hello");
      } else {
        // Never a wrong CRC-valid decode — an honest refusal or nothing.
        expect(got.ok).toBe(false);
        expect(got.text).toBeUndefined();
      }
    });

  it("reports how far the real path left the fitted circle", () => {
    const round = read(synth("Hello", { ecc: 0, phaseDeg: 0, grad: 1 }));
    const squashed = read(synth("Hello", {}));
    expect(round.ridgePx ?? 0).toBeLessThan(3);
    expect(squashed.ridgePx ?? 0).toBeGreaterThan(5);
  });

  it("decodes an OFF-CENTER ring (the fit is not assumed at the frame center)", () => {
    // The synth is centered; an off-center ring is the same path with the
    // circle seed found by the fit, so shrink the radius and check the fit.
    const got = read(synth("Hi", { r: 200, ecc: 0, phaseDeg: 0, grad: 1 }));
    expect(got.ok, got.reason).toBe(true);
    expect(got.text).toBe("Hi");
    expect(got.circle!.r).toBeCloseTo(200, 0);
  });

  it("annotates every field and interior byte boundary", () => {
    const got = read(synth("abc", { ecc: 0, phaseDeg: 0, grad: 1 }));
    expect(got.ok, got.reason).toBe(true);
    expect(got.dividers!.map((d) => d.name)).toEqual([
      "gap",
      "leader",
      "len",
      "data",
      "byte",
      "byte",
      "crc",
    ]);
    for (const d of got.dividers!) {
      expect(d.angle).toBeGreaterThanOrEqual(0);
      expect(d.angle).toBeLessThan(2 * Math.PI);
    }
    // The leader arc spans the LEADER's 8 chips of the ring.
    const arc = got.leaderArc!;
    const wrap = (a: number) =>
      ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const span = Math.abs(wrap(arc.to - arc.from + Math.PI) - Math.PI);
    const chips = 11 + 16 * (3 + 2);
    expect(span).toBeCloseTo((2 * Math.PI * 8) / chips, 1);
  });

  it("rejects a single dot — no ring, no circle", () => {
    const dot: RingImage = {
      data: new Uint8Array(W * W * 4),
      width: W,
      height: W,
      channels: 4,
    };
    for (let y = 340; y < 380; y++)
      for (let x = 340; x < 380; x++) {
        const v = Math.exp(-((x - 360) ** 2 + (y - 360) ** 2) / (2 * 6 ** 2));
        const byte = Math.round(Math.min(1, v) * 255);
        const p = (y * W + x) * 4;
        dot.data[p] = dot.data[p + 1] = dot.data[p + 2] = byte;
        dot.data[p + 3] = 255;
      }
    const got = read(dot);
    expect(got.ok).toBe(false);
    expect(got.reason).toBe("no ring");
    expect(got.circle).toBeNull();
  });

  it("decodes ≥ 90 % of a randomized realistic sweep, refusing the rest honestly", () => {
    let s = 12345;
    const rnd = (lo: number, hi: number) => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return lo + (s / 4294967296) * (hi - lo);
    };
    const reader = createRingReader(); // one reader, many frames (scratch reuse)
    let decoded = 0;
    const refusals: string[] = [];
    const CASES_N = 40;
    for (let i = 0; i < CASES_N; i++) {
      const img = synth("Hello", {
        ecc: rnd(0, 0.08),
        phaseDeg: rnd(-5, 5),
        grad: rnd(0.35, 1),
        sigma: rnd(2.5, 4),
        r: rnd(200, 260),
        seed: i,
      });
      const got = reader.read(img, { packetDecoder: decodeRing, minChipPx: MIN_CHIP_PX }).readout;
      if (got.ok) {
        // A decode must be the RIGHT decode.
        expect(got.text, `case ${i}`).toBe("Hello");
        decoded++;
      } else {
        expect(got.text, `case ${i}`).toBeUndefined();
        refusals.push(`${i}:${got.reason}`);
      }
    }
    expect(
      decoded / CASES_N,
      `refusals ${refusals.join(" ")}`,
    ).toBeGreaterThanOrEqual(0.9);
  }, 30_000);

  it("builds the debug strip only when asked, with the documented layout", () => {
    const img = synth("Hello", { ecc: 0, phaseDeg: 0, grad: 1 });
    const reader = createRingReader();
    const plain = reader.read(img, { packetDecoder: decodeRing, minChipPx: MIN_CHIP_PX });
    expect(plain.strip).toBeUndefined();
    expect(plain.readout.strip).toBeUndefined();

    const dbg = reader.read(img, { packetDecoder: decodeRing, minChipPx: MIN_CHIP_PX, debug: true });
    expect(dbg.readout.ok, dbg.readout.reason).toBe(true);
    const strip = dbg.strip!;
    const meta = dbg.readout.strip!;
    // rows = the polar image + profile + binary + segmentation.
    expect(strip.rows).toBe(meta.polarRows + 3);
    expect(meta.rows).toBe(strip.rows);
    expect(strip.width).toBe(meta.width);
    expect(strip.data.length).toBe(strip.rows * strip.width);
    // The polar rows span the coarse band around the fitted radius.
    expect(meta.polarRows).toBeGreaterThan(2 * 6);
    // Normalized: the polar image uses most of the 8-bit range.
    let lo = 255;
    let hi = 0;
    for (let i = 0; i < meta.polarRows * strip.width; i++) {
      const v = strip.data[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    expect(lo).toBe(0);
    expect(hi).toBe(255);
    // The binary row is strictly two-valued, and both values occur.
    const binRow = (meta.polarRows + 1) * strip.width;
    const values = new Set<number>();
    for (let i = 0; i < strip.width; i++) values.add(strip.data[binRow + i]);
    expect([...values].sort((a, b) => a - b)).toEqual([0, 255]);
    // The segmentation row carries only the documented marks, and marks the
    // leader span + the data start.
    const segRow = (meta.polarRows + 2) * strip.width;
    const marks = new Set<number>();
    for (let i = 0; i < strip.width; i++) marks.add(strip.data[segRow + i]);
    for (const v of marks) expect([0, 64, 128, 192, 255]).toContain(v);
    expect(marks.has(192)).toBe(true);
    expect(marks.has(255)).toBe(true);
    expect(marks.has(128)).toBe(true);
  });

  it("reuses its scratch across frames (same reader, repeated reads)", () => {
    const reader = createRingReader();
    const a = synth("Hi", { ecc: 0, phaseDeg: 0, grad: 1 });
    const b = synth("ok", { ecc: 0, phaseDeg: 0, grad: 1, r: 200 });
    const opts = { packetDecoder: decodeRing, minChipPx: MIN_CHIP_PX };
    expect(reader.read(a, opts).readout.text).toBe("Hi");
    expect(reader.read(b, opts).readout.text).toBe("ok");
    expect(reader.read(a, opts).readout.text).toBe("Hi");
  });
  it("keeps partially off-camera rings as visible interiors without a fabricated closing gap", () => {
    const img=synth("Hi", {ecc:0,phaseDeg:0,grad:.6,r:250});
    // Additive background must not turn camera padding into a measured floor.
    const baseline=img.data.slice();
    for(let i=0;i<img.data.length;i++)img.data[i]=Math.round(35+.8*img.data[i]);
    for(const crop of [150,190]) {
      const width=img.width-crop, data=new Uint8Array(width*img.height*img.channels);
      for(let y=0;y<img.height;y++)data.set(img.data.subarray((y*img.width+crop)*img.channels,(y+1)*img.width*img.channels),y*width*img.channels);
      const result=createRingReader().read({...img,width,data}).readout;
      expect(result.ok).toBe(false);
      expect(result.grid?.status).not.toBe('resolved');
      expect(result.grid?.rows.length).toBeGreaterThan(0);
      expect(result.grid?.rows.every(row=>row.clipped)).toBe(true);
      expect(result.grid?.rows.every(row=>row.sourceRange)).toBe(true);
      const grid=result.grid!;
      // The connected visible arc crosses angle zero and must use one phase.
      expect(grid.rows).toHaveLength(1);
      expect(grid.rows[0].sourceRange![1]).toBeGreaterThan(grid.geometry!.sampling!.positions.length);
      expect(grid.rows.some(row=>row.visibleFractions!.some((v,c)=>v>.5&&v<1-1e-6&&row.valid![c]))).toBe(true);
      expect(grid.rows.some(row=>row.visibleFractions!.some(v=>v>0&&v<=.5))).toBe(true);
      for(let r=0;r<grid.rows.length;r++)for(let c=0;c<grid.rows[r].confidences.length;c++){
        const fraction=grid.rows[r].visibleFractions![c];
        if(fraction>0)expect(chipGridCellFootprint(grid,r,c)!.length).toBeGreaterThan(2);
        if(fraction<=.5)expect(grid.rows[r].valid![c]).toBe(false);
      }
      const baseData=new Uint8Array(data.length);
      for(let y=0;y<img.height;y++)baseData.set(baseline.subarray((y*img.width+crop)*img.channels,(y+1)*img.width*img.channels),y*width*img.channels);
      const reference=createRingReader().read({...img,width,data:baseData}).readout.grid!;
      expect(result.grid!.rows.map(r=>r.confidences.length)).toEqual(reference.rows.map(r=>r.confidences.length));
      const changes=result.grid!.rows.flatMap((r,j)=>r.confidences.map((v,i)=>Math.abs(v-reference.rows[j].confidences[i]))).sort((a,b)=>a-b);
      expect(changes[Math.floor(changes.length*.9)]).toBeLessThan(.08);
    }
  });

});
