// The tile-match kernel on synthetic views of one texture, on the real core.

import { describe, expect, it } from "vitest";
import { makeMat } from "@lib/mat";
import type { TileMatchAnswer, TileMatchRequest } from "@lib/tile-match";
import { createTileMatchKernel, peakOf } from "@orchestrator/tile-match-kernel";
import type { KernelFrame } from "@orchestrator/vision-kernel";

const FOVEA = { width: 1440, height: 1080 }, ZOOM = 9, SCALE = 3;
const MIDDLE = { x: (FOVEA.width - 1) / 2, y: (FOVEA.height - 1) / 2 };

/** Smooth noise over wide px: two octaves of interpolated lattice values. */
function texture(seed: number) {
  const hash = (i: number, j: number, k: number) => {
    const v = Math.sin(i * 127.1 + j * 311.7 + k * 74.7 + seed) * 43758.5453;
    return v - Math.floor(v);
  };
  const octave = (x: number, y: number, k: number) => {
    const i = Math.floor(x), j = Math.floor(y), s = (t: number) => t * t * (3 - 2 * t), u = s(x - i), v = s(y - j);
    return (hash(i, j, k) * (1 - u) + hash(i + 1, j, k) * u) * (1 - v) + (hash(i, j + 1, k) * (1 - u) + hash(i + 1, j + 1, k) * u) * v;
  };
  return (x: number, y: number) => 40 + 90 * octave(x / 5, y / 5, 1) + 90 * octave(x / 17, y / 17, 2);
}

function frame(w: number, h: number, value: (x: number, y: number) => number, origin = { x: 0, y: 0 }): KernelFrame {
  const px = new Uint8Array(w * h * 4).fill(255);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) px.fill(Math.max(0, Math.min(255, Math.round(value(x, y)))), 4 * (y * w + x), 4 * (y * w + x) + 3);
  return { mat: makeMat(px, [h, w], 4), seq: 1, originX: origin.x, originY: origin.y };
}

const native = (p: number, s: number) => (p + 0.5) / s - 0.5;
const scene = texture(3);
const ORIGIN = { x: 400, y: 300 };
const wideView = (gain = 1, value = scene) =>
  frame(420 * SCALE, 220 * SCALE, (x, y) => gain * value(native(x, SCALE) + ORIGIN.x, native(y, SCALE) + ORIGIN.y), ORIGIN);

const TURN = 0.06;
/** Fovea px to upright fovea px: the camera sits turned by TURN. */
const H = [
  Math.cos(TURN), -Math.sin(TURN), MIDDLE.x - Math.cos(TURN) * MIDDLE.x + Math.sin(TURN) * MIDDLE.y,
  Math.sin(TURN), Math.cos(TURN), MIDDLE.y - Math.sin(TURN) * MIDDLE.x - Math.cos(TURN) * MIDDLE.y,
  0, 0, 1,
];
/** The fovea looking at wide px `at`, its brightness falling off toward one side. */
const foveaView = (at: { x: number; y: number }, value = scene) => {
  const s = SCALE / ZOOM;
  return frame(FOVEA.width * s, FOVEA.height * s, (x, y) => {
    const px = native(x, s), py = native(y, s);
    const u = H[0]! * px + H[1]! * py + H[2]!, v = H[3]! * px + H[4]! * py + H[5]!;
    return (0.5 + (0.4 * px) / FOVEA.width) * value(at.x + (u - MIDDLE.x) / ZOOM, at.y + (v - MIDDLE.y) / ZOOM);
  });
};
const request = (over: Partial<TileMatchRequest> = {}): TileMatchRequest =>
  ({ epoch: 1, skip: 0, frames: 1, homography: H, look: { x: [500, 720], y: [390, 430] }, tiles: true, ...over });
const kernel = () => createTileMatchKernel({ kind: "tile-match", foveaSize: FOVEA, wideScale: SCALE });
type Out = { values: unknown } | null;
const answer = (out: Out) => out!.values as TileMatchAnswer;

describe("tile-match kernel", () => {
  const AT = { x: 611.3, y: 408.7 };

  it("places the fovea and its tiles to a fraction of a wide pixel", async () => {
    const k = kernel();
    k.setParams({ request: request({ epoch: 7 }) });
    const r = answer(await k.process({ wide: wideView(), fovea: foveaView(AT) }));
    expect(r.epoch).toBe(7);
    expect(r.frame!.score).toBeGreaterThan(0.85);
    expect(r.frame!.second).toBeLessThan(0.6);
    expect(r.frame!.at.x).toBeCloseTo(AT.x, 0);
    expect(r.frame!.at.y).toBeCloseTo(AT.y, 0);
    expect(r.tiles.length).toBeGreaterThan(12);
    for (const t of r.tiles) {
      expect(Math.abs(AT.x + (t.fovea.x - MIDDLE.x) / ZOOM - t.wide.x), "x").toBeLessThan(0.15);
      expect(Math.abs(AT.y + (t.fovea.y - MIDDLE.y) / ZOOM - t.wide.y), "y").toBeLessThan(0.15);
      expect([t.wide.x % 20, t.wide.y % 20]).toEqual([0, 0]);
      expect(t.id).toBe((t.wide.y / 20) * 10_000 + t.wide.x / 20);
    }
  });

  it("answers only the frames asked for, after the skipped ones", async () => {
    const k = kernel();
    expect(await k.process({ wide: wideView(), fovea: foveaView(AT) })).toBeNull();
    k.setParams({ request: request({ skip: 1, frames: 1, tiles: false }) });
    expect(await k.process({ wide: wideView(), fovea: foveaView(AT) })).toBeNull();
    expect(answer(await k.process({ wide: wideView(), fovea: foveaView(AT) })).tiles).toEqual([]);
    expect(await k.process({ wide: wideView(), fovea: foveaView(AT) })).toBeNull();
  });

  it("takes out what the fovea shows wherever it looks", async () => {
    const k = kernel(), ghost = (y: number) => (y > 190 && y < 290 ? 120 : 0);
    const seen = (at: typeof AT) => {
      const view = foveaView(at), px = view.mat;
      for (let i = 0; i < px.length; i++) if (i % 4 < 3) px[i] = Math.min(255, 0.5 * px[i]! + ghost(Math.floor(i / 4 / 480)) * (1 + Math.sin(i / 4 / 3)));
      return view;
    };
    const ask = async (epoch: number, still: boolean, at = AT) => {
      k.setParams({ request: request({ epoch, still }) });
      return answer(await k.process({ wide: wideView(), fovea: seen(at) }));
    };
    const before = await ask(1, false);
    for (let i = 0; i < 8; i++) await ask(2 + i, false, { x: 540 + 20 * i, y: 395 + 4 * i });
    const after = await ask(10, true);
    expect(after.frame!.score).toBeGreaterThan(before.frame!.score + 0.1);
    expect(after.tiles.length).toBeGreaterThan(before.tiles.length);
    expect(after.frame!.at.x).toBeCloseTo(AT.x, 0);
  });

  it("drops an answer whose request was replaced meanwhile", async () => {
    const k = kernel();
    k.setParams({ request: request({ epoch: 1 }) });
    const pending = k.process({ wide: wideView(), fovea: foveaView(AT) });
    k.setParams({ request: request({ epoch: 2 }) });
    expect(await pending).toBeNull();
    expect(answer(await k.process({ wide: wideView(), fovea: foveaView(AT) })).epoch).toBe(2);
  });

  it("finds nothing where it may not look, and no tile without texture on both axes", async () => {
    const k = kernel();
    k.setParams({ request: request({ look: { x: [5000, 5100], y: [390, 430] } }) });
    expect(answer(await k.process({ wide: wideView(), fovea: foveaView(AT) })).frame).toBeNull();
    const stripes = (x: number) => 128 + 90 * Math.sin(x / 4 + Math.sin(x / 31));
    k.setParams({ request: request({ epoch: 3 }) });
    expect(answer(await k.process({ wide: wideView(1, stripes), fovea: foveaView(AT, stripes) })).tiles).toEqual([]);
  });

  it("counts another peak as second best, not the slope of a broad one", () => {
    const map = (rival: number) => {
      const bump = (x: number, y: number, cx: number, r: number) => Math.exp(-((x - cx) ** 2 + (y - 20) ** 2) / r ** 2);
      return makeMat(Float32Array.from({ length: 120 * 40 }, (_, i) => {
        const x = i % 120, y = Math.floor(i / 120);
        return 0.9 * bump(x, y, 30, 25) + rival * bump(x, y, 100, 6);
      }), [40, 120]);
    };
    expect(peakOf(map(0), 6)).toMatchObject({ score: expect.closeTo(0.9, 5), second: -1 });
    expect(peakOf(map(0.85), 6)!.second).toBeCloseTo(0.85, 2);
  });

  it("a peak on the map's border is none", () => {
    expect(peakOf(makeMat(Float32Array.from([9, 0, 0, 0, 1, 0, 0, 0, 0]), [3, 3]))).toBeNull();
  });
});
