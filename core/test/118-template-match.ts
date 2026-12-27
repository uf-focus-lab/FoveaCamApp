// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// `template-match` finds the needle where it was cut, says how sure the place is, shows its
// scores on request, gives a needle without texture no score, and goes
// on with a replaced haystack.
import assert from "node:assert/strict";
import * as Graph from "core/Graph";
import type { MatchResult } from "core/Tracker";
import { minMaxLoc, type Mat } from "core/Vision";
import { waitUntil } from "./support/sim.ts";

const picture = (width: number, height: number, at: (x: number, y: number) => number): Mat<Uint8Array> =>
  Object.assign(Uint8Array.from({ length: width * height * 4 }, (_, i) => {
    const p = i >> 2;
    return i % 4 === 3 ? 255 : at(p % width, Math.floor(p / width)) + (i % 4) * 9;
  }), { shape: [height, width], channels: 4 });
const grain = (x: number, y: number) => ((x * 73 + y * 151 + ((x * y) % 97) * 31) >> 2) % 200;
const texture = (x: number, y: number) => grain(x >> 1, y >> 1);
const view = (dx: number) => picture(240, 160, (x, y) => texture(x + dx, y));
const AT = { x: 81, y: 47 }, SIZE = { width: 60, height: 40 };
const needle = picture(SIZE.width, SIZE.height, (x, y) => texture(x + AT.x, y + AT.y));

const source = (image: Mat) => ({ kind: "test-source", inputs: [], params: { image, fps: 60, hostClock: true } });
const apply = (haystack: Mat, tile: Mat, params: object) => Graph.apply("test", { nodes: {
  needle: source(tile), haystack: source(haystack),
  match: { kind: "template-match", inputs: ["needle", "haystack"], params },
} } as unknown as Graph.Description);
const at = (r: MatchResult, x: number, y: number) => Math.hypot(r.rect.x - x, r.rect.y - y) < 0.3;
const epoch = () => Graph.report().find(({ id }) => id === "match")!.epoch;

try {
  apply(view(0), needle, { heatmap: true });
  let last: MatchResult | null = null;
  const untap = Graph.tap<MatchResult>("match", (r) => { last = r; });
  const next = async (what: string, ok: (r: MatchResult) => boolean = () => true) => {
    last = null;
    await waitUntil(() => last !== null && ok(last), 3000, what);
    return last!;
  };

  const found = await next("a match");
  assert(at(found, AT.x, AT.y) && found.sharp && found.score > 0.5, JSON.stringify({ ...found, heatmap: null }));
  assert.deepEqual([found.rect.width, found.rect.height], [SIZE.width, SIZE.height]);
  assert.deepEqual(found.origin, { x: 0, y: 0 });
  assert(found.seq > 0 && found.deviceTimestamp > 0);
  assert.deepEqual([found.heatmap!.shape, found.heatmap!.channels], [[160, 240], 1]);
  const { max } = minMaxLoc(found.heatmap!);
  assert.deepEqual([max.x, max.y], [AT.x + SIZE.width / 2, AT.y + SIZE.height / 2]);

  assert(Graph.patch("test", "match", { heatmap: false }));
  await next("a result without scores", (r) => r.heatmap === undefined);

  // Blobs wider than the smoothing: at random, then the same again every 40 px.
  const blob = Array.from({ length: 30 * 30 }, (_, i) => ((i * 7919 + 13) ** 2 % 9973) % 200);
  const blobs = (period: number) => (x: number, y: number) => blob[Math.floor(y / 8) * 30 + Math.floor((x % period) / 8)]!;
  const cut = (period: number) => picture(SIZE.width, SIZE.height, (x, y) => blobs(period)(x + 45, y + AT.y));
  apply(picture(240, 160, blobs(240)), cut(240), { heatmap: false });
  await next("one place", (r) => r.sharp && r.rivals.every(({ score }) => score < 0.92 * r.score) && Math.abs(r.rect.x - 45) < 1);
  // So faint that chance scores about as well elsewhere: a second place says nothing.
  const WIDE = { width: 100, height: 70 };
  const noise = Array.from({ length: WIDE.width * WIDE.height }, (_, i) => ((i * 6151 + 7) ** 2 % 9949) % 200);
  const faint = (x: number, y: number) => 0.1 * blobs(40)(x + 45, y + AT.y) + 0.9 * noise[y * WIDE.width + x]!;
  apply(picture(240, 110, blobs(40)), picture(WIDE.width, WIDE.height, faint), { heatmap: false });
  const weak = await next("a faint match", (r) => r.rect.width === WIDE.width && r.score > 0 && r.score < 0.15);
  assert.deepEqual(weak.rivals, [], JSON.stringify(weak));
  apply(picture(240, 160, blobs(40)), cut(40), { heatmap: false });
  const twice = await next("a picture that repeats", (r) => r.rivals.length > 0);
  for (const at of twice.rivals.filter(({ score }) => score > 0.92 * twice.score)) assert(Math.abs(at.x - twice.rect.x - 40 * Math.round((at.x - twice.rect.x) / 40)) <= 1 && Math.abs(at.y - twice.rect.y) <= 1, JSON.stringify(twice));
  // A bar without an end or a detail fits everywhere along itself.
  const bar = (x: number, y: number) => 30 + 180 * Math.exp(-(((y - 80) / 5) ** 2)) + ((x * 31 + y * 17) % 3);
  apply(picture(240, 160, bar), picture(SIZE.width, SIZE.height, (x, y) => bar(x + 7, y + AT.y) + ((x * 5 + y * 3) % 2)), { heatmap: false });
  await next("a bar is no place", (r) => !r.sharp);
  apply(view(0), needle, { heatmap: false });

  const before = epoch();
  apply(view(11), needle, { heatmap: false });
  await next("the replaced haystack", (r) => at(r, AT.x - 11, AT.y));
  apply(view(11), picture(SIZE.width, SIZE.height, () => 90), { heatmap: false });
  await next("no score without texture", (r) => r.score === 0);
  assert.equal(epoch(), before);

  apply(view(0), view(0), {});
  apply(picture(60, 40, texture), view(0), {});
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(Graph.report().find(({ id }) => id === "match")!.state, "running");
  untap();
} finally {
  Graph.apply("test", {});
}
console.log("118-template-match: ok");
