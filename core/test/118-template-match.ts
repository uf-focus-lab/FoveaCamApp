// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// `template-match` finds the needle where the pixel operations of core/Vision say it
// is, shows its scores on request, gives a needle without texture no score, and goes
// on with a replaced haystack.
import assert from "node:assert/strict";
import * as Graph from "core/Graph";
import type { MatchResult } from "core/Tracker";
import { convertType, cvtColor, gaussian, matchTemplate, minMaxLoc, slice, type Mat } from "core/Vision";
import { waitUntil } from "./support/sim.ts";

const picture = (width: number, height: number, at: (x: number, y: number) => number): Mat<Uint8Array> =>
  Object.assign(Uint8Array.from({ length: width * height * 4 }, (_, i) => {
    const p = i >> 2;
    return i % 4 === 3 ? 255 : at(p % width, Math.floor(p / width)) + (i % 4) * 9;
  }), { shape: [height, width], channels: 4 });
const texture = (x: number, y: number) => ((x * 73 + y * 151 + ((x * y) % 97) * 31) >> 2) % 200;
const view = (dx: number) => picture(120, 80, (x, y) => texture(x + dx, y));
const AT = { x: 41, y: 23 }, SIZE = { width: 30, height: 20 };
const needle = picture(SIZE.width, SIZE.height, (x, y) => texture(x + AT.x, y + AT.y));

const source = (image: Mat) => ({ kind: "test-source", inputs: [], params: { image, fps: 60, hostClock: true } });
const apply = (haystack: Mat, tile: Mat, params: object) => Graph.apply("test", { nodes: {
  needle: source(tile), haystack: source(haystack),
  match: { kind: "template-match", inputs: ["needle", "haystack"], params },
} } as unknown as Graph.Description);
/** The smoothed scores by core/Vision, and their peak. */
const expected = async (haystack: Mat) => {
  const map = gaussian(await matchTemplate(cvtColor(haystack, "RGBA2GRAY"), cvtColor(needle, "RGBA2GRAY"), "CCOEFF_NORMED"), 9, 10);
  const { max } = minMaxLoc(map);
  return { map, rect: { x: max.x, y: max.y, ...SIZE }, score: max.value };
};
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
  const { map, rect, score } = await expected(view(0));
  assert.deepEqual(found.rect, rect);
  assert(Math.hypot(rect.x - AT.x, rect.y - AT.y) < 5, "near where the needle was cut");
  assert(Math.abs(found.score - score) < 1e-6, `${found.score} is not ${score}`);
  assert.deepEqual(found.origin, { x: 0, y: 0 });
  assert(found.seq > 0 && found.deviceTimestamp > 0);
  const centred = convertType(slice(map, { x: -SIZE.width / 2, y: -SIZE.height / 2, width: 120, height: 80 }), "8U", 255, 0);
  assert.deepEqual([found.heatmap!.shape, found.heatmap!.channels], [[80, 120], 1]);
  assert.deepEqual(new Uint8Array(found.heatmap!), new Uint8Array(centred as Uint8Array));

  assert(Graph.patch("test", "match", { heatmap: false }));
  await next("a result without scores", (r) => r.heatmap === undefined);

  // Blobs wider than the smoothing: at random, then the same again every 40 px.
  const blob = Array.from({ length: 30 * 30 }, (_, i) => ((i * 7919 + 13) ** 2 % 9973) % 200);
  const blobs = (period: number) => (x: number, y: number) => blob[Math.floor(y / 8) * 30 + Math.floor((x % period) / 8)]!;
  const cut = (period: number) => picture(SIZE.width, SIZE.height, (x, y) => blobs(period)(x + 45, y + AT.y));
  apply(picture(120, 80, blobs(120)), cut(120), { heatmap: false });
  await next("one place", (r) => !r.rivals.length && Math.abs(r.rect.x - 45) < 5);
  // So faint that chance scores about as well elsewhere: a second place says nothing.
  const noise = Array.from({ length: SIZE.width * SIZE.height }, (_, i) => ((i * 6151 + 7) ** 2 % 9949) % 200);
  const faint = (x: number, y: number) => 0.25 * blobs(40)(x + 45, y + AT.y) + 0.75 * noise[y * SIZE.width + x]!;
  apply(picture(120, 80, blobs(40)), picture(SIZE.width, SIZE.height, faint), { heatmap: false });
  const weak = await next("a faint match", (r) => r.score > 0.05 && r.score < 0.35);
  assert.deepEqual(weak.rivals, [], JSON.stringify(weak));
  apply(picture(120, 80, blobs(40)), cut(40), { heatmap: false });
  const twice = await next("a picture that repeats", (r) => r.rivals.length > 0);
  for (const at of twice.rivals) assert(Math.abs((at.x - twice.rect.x + 400) % 40) <= 1 && Math.abs(at.y - twice.rect.y) <= 1, JSON.stringify(twice));
  apply(view(0), needle, { heatmap: false });

  const before = epoch(), { rect: moved } = await expected(view(11));
  assert.notDeepEqual(moved, rect);
  apply(view(11), needle, { heatmap: false });
  await next("the replaced haystack", (r) => r.rect.x === moved.x && r.rect.y === moved.y);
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
