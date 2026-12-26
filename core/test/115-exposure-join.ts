// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The recorder's native exposure join writes the same bytes as the TypeScript
// join: both take the records of one run of the fake controller (visits of one
// and two eyes, a sweep, timed exposures) and the same synthetic frames, with
// drops, extra frames, reordering, gaps and expiry, in many interleavings.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McapIndexedReader } from "@mcap/core";
import { Recorder, steadyNowNs } from "core";
import { Device } from "core/Controller";
import { type ExposureRecord, open } from "core/Motion";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import type { ExposureJoin as Reference } from "../../app/lib/exposure-record.ts";
import { recording } from "./support/recording.ts";
import { MotionController } from "./support/motion-controller.ts";
import { waitUntil } from "./support/sim.ts";

const app = fileURLToPath(new URL("../../app", import.meta.url));
const bundle = buildSync({ entryPoints: [`${app}/lib/exposure-record.ts`], bundle: true, write: false, logLevel: "error", format: "esm", alias: { "@lib": `${app}/lib` } });
const { encodeExposureRecord, ExposureJoin } = (await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0]!.text).toString("base64"))) as typeof import("../../app/lib/exposure-record.ts");

type Join = {
  nameVisit(id: number, target: string): void;
  record(i: number, now: bigint): void;
  frame(eye: 0 | 1, seq: number, logTimeNs: bigint, tNs: bigint, now: bigint): void;
  flush(now: bigint, all: boolean): void;
  take(): { posts: string[]; notes: string[] };
};
const seam = Recorder as unknown as {
  __testExposureJoin(): { port: never; records(): number; join(l: boolean, r: boolean, named: boolean): Join };
  __testJsonNumber(v: number): string;
};

let state = 1;
const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
const below = (n: number) => Math.floor(random() * n);

{
  const bytes = new DataView(new ArrayBuffer(8));
  const values = [0, -0, 1, -1, 0.1, 1e-6, 1e-7, 1.5e-7, 123456789012345680000, 1e21, 1.25e21, 5e-324, 1.7976931348623157e308, NaN, Infinity, 100, 1e20, 0.000001234];
  for (let i = 0; i < 200_000; i++) {
    bytes.setUint32(0, below(2 ** 31) * 2);
    bytes.setUint32(4, below(2 ** 31) * 2);
    values.push(bytes.getFloat64(0), (random() - 0.5) * 10 ** below(12), Math.fround(random() * 200 - 100));
  }
  for (const v of values) assert.equal(seam.__testJsonNumber(v), JSON.stringify(v));
}

if (process.platform === "win32") {
  console.log("115-exposure-join: controller run skipped (requires openpty)");
  process.exit(0);
}

const fake = await MotionController.start();
const device = new Device(fake.path);
await device.verifyVersion();
await device.enable();
const motion = open(device);
const records: ExposureRecord[] = [];
motion.onExposure((r) => records.push(r));
const bench = seam.__testExposureJoin();
const unlink = motion.linkRecords(bench.port);
const dir = mkdtempSync(join(tmpdir(), "exposure-join-"));
const recorder = recording("recorder/exposures", join(dir, "run.fcap"), { exposures: { topic: "exposures", calibrationTopic: "calibrations", namedVisits: true } });
Recorder.addDataStream(recorder, "exposures");
motion.setCalibration({ id: "cal-test" });
Recorder.setCalibration(recorder, "cal-test", '{"id":"cal-test"}');
Recorder.nameVisit(recorder, 11, "A");
const unlinkRecorder = motion.linkRecords(Recorder.exposuresIn(recorder) as never);

const RECORDS = 60;
motion.follow("both", { volts: { x: 0, y: 0 } });
await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 2000, "streaming");
const at = (x: number, y: number) => ({ volts: { x, y } });
await motion.visits([
  { id: 11, eye: "both", target: at(-1, 0.3), dwellUs: 2000, pulseUs: 2000 },
  { id: 12, eye: "L", target: at(0, 0), shape: { kind: "ring", periodUs: 4000, ampRad: 0.3 }, dwellUs: 4000, pulseUs: 3000 },
  { id: 13, eye: "R", target: at(1, -0.7), dwellUs: 2000, pulseUs: 2000 },
], { repeat: true });
await waitUntil(() => records.length >= RECORDS && bench.records() >= RECORDS, 20_000, "records");
await fake.corruptRecord();
await waitUntil(() => records.some((r) => r.status === "Unrecorded"), 5000, "an unrecorded trigger");
assert.equal(motion.probe().unrecorded, 1);
unlink();
unlinkRecorder();
motion.close();
Recorder.finishExposures(recorder);
assert.deepEqual(Recorder.takeExposureNotes(recorder), []);
await Recorder.finalize(recorder, 1);
Recorder.destroy(recorder);
device.close();
{
  const file = readFileSync(join(dir, "run.fcap"));
  rmSync(dir, { recursive: true });
  const reader = await McapIndexedReader.Initialize({ readable: {
    size: async () => BigInt(file.length),
    read: async (offset, length) => file.subarray(Number(offset), Number(offset + length)),
  } });
  const counted = [];
  for await (const { metadata } of reader.readMetadata({ name: "fovea:finalize" })) counted.push(metadata.get("unrecordedExposures"));
  assert.deepEqual(counted, ["1"], "the recording counts it");
  const topics = new Map([...reader.channelsById].map(([id, { topic }]) => [id, topic]));
  const written: { topic: string; doc: { exposureId: number; targetId: string | null } }[] = [];
  for await (const { channelId, data } of reader.readMessages()) written.push({ topic: topics.get(channelId)!, doc: JSON.parse(Buffer.from(data).toString()) });
  assert.equal(written[0]!.topic, "calibrations", "a calibration precedes the records that name it");
  const docs = written.filter(({ topic }) => topic === "exposures").map(({ doc }) => doc);
  assert.equal(written.length, docs.length + 1);
  assert(docs.length >= RECORDS);
  for (const { exposureId, targetId } of docs) assert.equal(targetId, records.find(({ id }) => id === exposureId)!.visitId === 11 ? "A" : null);
}
assert(records.some((r) => r.left && !r.right) && records.some((r) => r.left && r.right), "one and two eyes");
assert(records.some((r) => r.left?.segments.length), "segments");

type Step = (native: Join, js: Reference) => void;
function run(named: boolean, eyes: { L?: string; R?: string }, steps: Step[]) {
  const names = new Map([[11, 'ring "one"\n'], [12, "B\u00e9\u0001"]]);
  const native = bench.join(!!eyes.L, !!eyes.R, named);
  const posts: string[] = [], notes: string[] = [];
  const js = new ExposureJoin({
    streams: eyes,
    ...(named && { targetOf: (r: ExposureRecord) => (r.visitId === null ? null : names.get(r.visitId) ?? null) }),
    post: (r) => posts.push(encodeExposureRecord(r)),
    onSlip: (eye, detail) => notes.push(`${eye}: ${detail}`),
  });
  if (named) names.forEach((target, id) => native.nameVisit(id, target));
  for (const step of steps) step(native, js);
  const out = native.take();
  assert.deepEqual(out.posts, posts);
  assert.deepEqual(out.notes.filter((n) => !n.startsWith("calibration ")), notes);
  return { posts: posts.length, matched: posts.filter((p) => !p.includes('"sequence":-1')).length, slips: notes.length };
}

const strobed = records.slice(0, RECORDS).flatMap((r) => [r.left, r.right]).filter((e) => e?.riseNs).length;
const total = { posts: 0, matched: 0, slips: 0 };
for (let round = 0; round < 400; round++) {
  let now = 1_000_000_000n;
  const queues: Step[][] = [records.slice(0, RECORDS).map((r, i) => (n, js) => {
    n.record(i, now);
    js.addRecord(r, now);
  })];
  for (const eye of [0, 1] as const) {
    let seq = below(5);
    const frames: Step[] = [];
    const push = (tNs: bigint) => {
      const at = seq++, logTimeNs = tNs + BigInt(below(9_000_000));
      const step: Step = (n, js) => {
        n.frame(eye, at, logTimeNs, tNs, now);
        js.addFrame({ stream: eye ? "right" : "left", seq: at, logTimeNs, tNs }, now);
      };
      frames.push(step);
    };
    for (const r of records.slice(0, RECORDS)) {
      const e = eye ? r.right : r.left;
      if (!e?.riseNs) continue;
      const fate = round === 0 ? 1 : random();
      if (fate < 0.03) { seq++; continue; } // written nowhere
      if (fate < 0.05) continue; // never made
      if (fate < 0.07) push(e.riseNs - 40_000_000n); // an extra one
      push(fate < 0.09 ? e.riseNs - 1n : e.riseNs + BigInt(below(1_000_000)));
    }
    for (let i = 1; i < frames.length; i++) if (round && random() < 0.05) [frames[i - 1], frames[i]] = [frames[i]!, frames[i - 1]!];
    queues.push(frames);
  }
  const steps: Step[] = [];
  const lead = below(3);
  while (queues.some((q) => q.length)) {
    const from = random() < 0.4 ? queues[lead]! : queues[below(3)]!;
    const step = from.shift();
    if (step) steps.push(step);
    if (round && random() < 0.1) steps.push((n, js) => {
      now += BigInt(below(round % 2 ? 700_000_000 : 40_000_000));
      n.flush(now, false);
      js.flush(now);
    });
  }
  steps.push((n, js) => {
    n.flush(now, true);
    js.flush(now, true);
  });
  const eyes = round % 5 === 4 ? { L: "left" } : { L: "left", R: "right" };
  const seen = run(round % 2 === 0, eyes, steps);
  if (round === 0) assert.equal(seen.matched, strobed, "an undisturbed run matches every strobe");
  total.posts += seen.posts;
  total.matched += seen.matched;
  total.slips += seen.slips;
}
assert(total.slips > 0 && total.matched < total.posts);
console.log(`115-exposure-join: ${total.posts} records byte-identical (${total.matched} matched, ${total.slips} slips) at ${steadyNowNs()}`);
process.exit(0);
