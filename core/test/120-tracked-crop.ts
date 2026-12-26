// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A crop follows a tracker without JavaScript: test-source -> fovea (with test-track)
// -> template-match, whose results carry the crop's origin. A tracker comes, goes and
// is replaced while the crop runs.
import assert from "node:assert/strict";
import * as Graph from "core/Graph";
import type { MatchResult } from "core/Tracker";
import type { Mat } from "core/Vision";
import { waitUntil } from "./support/sim.ts";

const WIDE = { width: 320, height: 200 }, SIZE = { width: 80, height: 60 };
const picture = ({ width, height }: typeof SIZE): Mat<Uint8Array> =>
  Object.assign(Uint8Array.from({ length: width * height * 4 }, (_, i) => (i * 73 >> 3) % 251), { shape: [height, width], channels: 4 });
const source = (image: Mat) => ({ kind: "test-source", inputs: [], params: { image, fps: 60, hostClock: true } });
const wide = picture(WIDE), needle = picture({ width: 20, height: 20 });
const RECT = { x: 10, y: 20, ...SIZE };
const output = {
  ...WIDE, maxWidth: WIDE.width, maxHeight: WIDE.height, channels: 4, stride: WIDE.width * 4,
  bytesPerFrame: WIDE.width * WIDE.height * 4, maxBytes: WIDE.width * WIDE.height * 4, dtype: "U8", pixelFormat: "RGBA8",
};
let track = { hz: 60, latencyMs: 5, goal: { x: 200, y: 100 }, found: true };
let params: Record<string, unknown> = { rect: RECT };
const apply = (tracker?: string) => Graph.apply("test", { nodes: {
  wide: source(wide), needle: source(needle),
  ...(tracker && { [tracker]: { kind: "test-track", inputs: [], params: { ...track } } }),
  crop: { kind: "fovea", inputs: tracker ? ["wide", tracker] : ["wide"], params, output },
  match: { kind: "template-match", inputs: ["needle", "crop"], params: {} },
} } as unknown as Graph.Description);
const steer = (next: object) => assert(Graph.patch("test", "crop", params = { rect: RECT, ...next }));
const move = (tracker: string, next: object) => assert(Graph.patch("test", tracker, track = { ...track, ...next }));
const block = (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;); };
const epoch = () => Graph.report().find(({ id }) => id === "crop")!.epoch;
const around = ({ x, y }: { x: number; y: number }) => ({ x: x - SIZE.width / 2, y: y - SIZE.height / 2 });

try {
  apply();
  let last: MatchResult | null = null;
  const untap = Graph.tap<MatchResult>("match", (r) => { last = r; });
  const at = (origin: { x: number; y: number }, what: string) => {
    last = null;
    return waitUntil(() => last?.origin.x === origin.x && last.origin.y === origin.y, 2000, what);
  };
  await at(RECT, "the crop's own place");
  const first = epoch();

  apply("one");
  await at(RECT, "still there: nobody asked to follow");
  steer({ track: { follow: 1, ...SIZE } });
  await at(around(track.goal), "around the object");

  move("one", { goal: { x: 150, y: 90 } });
  block(300);
  last = null;
  await waitUntil(() => last !== null, 1000, "a result");
  assert.deepEqual(last!.origin, around(track.goal), "the crop moved while JavaScript stood still");

  move("one", { found: false, goal: { x: 60, y: 60 } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await at(around({ x: 150, y: 90 }), "an object out of sight leaves the crop");
  move("one", { found: true });
  await at(around(track.goal), "seen again");

  apply();
  await at(around(track.goal), "a tracker that goes leaves the crop");
  track = { ...track, goal: { x: 180, y: 120 } };
  apply("two");
  await at(around(track.goal), "the next tracker moves it");

  steer({});
  await at(RECT, "let go");
  assert.equal(epoch(), first, "one crop throughout");
  untap();
  console.log("OK: a crop follows the tracked object by itself");
} finally {
  Graph.apply("test", {});
}
process.exit(0);
