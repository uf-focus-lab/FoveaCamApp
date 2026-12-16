// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The COMPRESSION
// brick (`attachCompressPipe`). A native thread reads a SOURCE raw12p pipe via
// an IN-PROCESS OwnedFrame tap (NOT a SHM ring — rings = IPC/JS-worker
// boundaries ONLY), zlib-compresses each frame INDEPENDENTLY,
// and republishes an opaque `/zlib` blob into an output pipe via the ring-v5
// payloadBytes path. The recorder (a JS-worker consumer) reads the OUTPUT ring —
// that boundary stays a ring, correctly.
//
// NO hardware: the Aravis fake camera drives a `camera/.../raw12p` packed tap
// (as in test 30 — a whole-byte Mono8 wire format proves the format-agnostic
// plumbing; a genuine 12p wire capture needs hardware). Compress taps THAT source.
// Proves:
//   1. Consumer-gated demand cascade: connecting the OUTPUT pipe opens the tap +
//      connects the raw12p SOURCE (so its capture tap runs) AND spawns the
//      runner; the source is idle until then.
//   2. Round-trip byte-identity: each output blob decompresses (node zlib) to
//      the EXACT raw12p source frame bytes at the same deviceTimestamp
//      (per-frame independent → decompresses alone); okResult.bytes == the
//      compressed blob length; source width/height forwarded.
//   3. The output advert's pixelFormat carries the `/zlib` suffix; the topology
//      row is kind "compress" with the source as its input edge; the meter probe
//      reports sane ingest counts.
//   4. detach tears down cleanly (close tap + join runner + release source) →
//      natural exit 0.
// Run UNSANDBOXED: /opt/homebrew/bin/node core/test/32-compress-pipe.ts

import { brickStats } from "./support/bricks.ts";
import assert from "node:assert/strict";
import { basename, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { inflateSync } from "node:zlib";
import { Testing, Aravis, Pipe, Topology, __origin__, cleanup } from "core";

type ReaderHandle = object;
type Meta = { deviceTimestamp?: bigint; systemTimestamp?: bigint };
type Ok = {
  seq: bigint;
  width: number;
  height: number;
  bytes?: number;
  meta: Meta;
};
type NotYet = { notYet: true };
type Gone = { gone: true; oldestSeq: bigint };
type Closed = { closed: true };
type SeqResult = Ok | NotYet | Gone | Closed | null;
type ReaderAddon = {
  open(seg: string): ReaderHandle;
  readSeqInto(h: ReaderHandle, dest: ArrayBuffer, wantSeq: bigint): SeqResult;
  close(h: ReaderHandle): void;
};

const require = createRequire(import.meta.url);
const prefix = basename(__origin__, ".node");
const reader = require(
  join(dirname(__origin__), `${prefix}-shm-reader.node`),
) as ReaderAddon;

const P = Pipe as unknown as {
  advertise(spec: Record<string, unknown>): number;
  connect(id: string): { shmName: string };
  disconnect(id: string): number;
  close(id: string): void;
  drop(id: string): void;
  list(): Array<{ id: string; spec: { pixelFormat: string } }>;
};
const A = Aravis;
const T = Topology as unknown as {
  report(): Array<{
    id: string;
    kind: string;
    inputs: Array<{ from: string }>;
    output?: { pixelFormat?: string };
  }>;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isOk = (r: SeqResult): r is Ok =>
  typeof r === "object" && r !== null && "seq" in r;
const isGone = (r: SeqResult): r is Gone =>
  typeof r === "object" && r !== null && (r as Gone).gone === true;

// --- fake-camera raw12p geometry (probe one frame) ---------------------------
Testing.enableFakeCamera();
const cams = await A.Camera.list();
assert(cams.length > 0, "fake camera enumerated");
const camera = cams[0]!;
const unpacked = process.env.FOVEA_TEST_UNPACKED_RAW === "1";
if (unpacked) camera.pixel_format = "Mono16";
const kind = unpacked ? "raw" : "raw12p";
const pixelFormat = unpacked ? "Mono16" : "Mono8";
const dtype = unpacked ? "U16" : "U8";
const probe = await camera.grab(2_000_000);
const [H, W] = probe.raw.shape as [number, number];
const CH = probe.raw.channels ?? (probe.raw.shape.length === 3 ? probe.raw.shape[2]! : 1);
const BPE = probe.raw.BYTES_PER_ELEMENT;
probe.release?.();
const bytesPerFrame = W * H * CH * BPE; // whole-byte fake → packed == unpacked
const rowBytes = W * CH * BPE;
const rows = H;

// --- pipes: a raw12p SOURCE (packed tap) + a `/zlib` COMPRESS output ----------
const SRC = `test/compress/${kind}`;
const OUT = "test/compress/out";
// Worst-case compressed size ≈ srcLen + srcLen/1000 + tens of bytes; generous so
// a near-incompressible frame never trips offer()'s cap.
const OUT_MAX = bytesPerFrame + Math.ceil(bytesPerFrame / 1000) + 128;
const N = 5;

const sourceSpec = {
  id: SRC,
  pixelFormat,
  dtype,
  width: W,
  height: H,
  channels: 1,
  stride: rowBytes,
  bytesPerFrame,
  maxWidth: unpacked ? W : rowBytes,
  maxHeight: rows,
  maxBytes: bytesPerFrame,
  ringDepth: 16,
};
P.advertise(sourceSpec);
P.advertise({
  id: OUT,
  pixelFormat: `${pixelFormat}/zlib`,
  dtype,
  width: W,
  height: H,
  channels: 1,
  stride: rowBytes,
  bytesPerFrame,
  // Compress forwards the SOURCE packed dims (width=rowBytes, height=rows), so
  // the output slot must admit that footprint (offer() guards width>maxWidth).
  maxWidth: unpacked ? W : rowBytes,
  maxHeight: rows,
  maxBytes: OUT_MAX,
  ringDepth: 16,
});

assert.equal(A.attachBrick(kind, SRC, { camera }), true, "attachRaw12pPipe succeeds");
assert.equal(A.attachBrick("compress", OUT, { inputs: [SRC], params: { level: -1 } }), true,
  "attachCompressPipe succeeds");

// A second camera subscriber must not make this disconnected brick look live.
const ACTIVE = "test/compress/active-camera";
P.advertise({ ...sourceSpec, id: ACTIVE });
A.attachBrick(kind, ACTIVE, { camera });
P.connect(ACTIVE);
try {
  const until = Date.now() + 3000;
  while ((brickStats(ACTIVE)?.outputs.shm.count ?? 0) === 0) {
    assert.ok(Date.now() < until, "other camera subscriber published");
    await sleep(10);
  }
  assert.equal(Topology.report().find((p) => p.id === SRC)?.state, "parked");
} finally {
  P.drop(ACTIVE);
}

// --- 1: consumer-gated — source + runner idle until the OUTPUT is connected ---
{
  await sleep(200); // a live tap/runner would ingest many frames here
  const probe = brickStats(OUT);
  assert(probe, "compress pipe present in compressProbeAll while attached");
  assert.equal(probe.inputs.frame.count, 0, "runner parked → 0 frames ingested");
  console.log("32-compress: consumer-gated (parked → 0 frames) OK.");
}

// Connect the raw12p SOURCE ring too, so we can byte-verify against it (its tap
// also runs once ANY consumer connects; compress adds a second refcount).
const { shmName: srcShm } = P.connect(SRC);
const srh = reader.open(srcShm);
const srcDst = new ArrayBuffer(bytesPerFrame);

// Connecting the OUTPUT cascades: gate → open tap + connect(SRC) + spawn runner.
const { shmName: outShm } = P.connect(OUT);
const orh = reader.open(outShm);
const outDst = new ArrayBuffer(OUT_MAX);

// FIFO-read output seq `want`, polling NotYet with a deadline.
const readOut = async (want: number): Promise<Ok> => {
  const deadline = Date.now() + 5000;
  let w = want;
  for (;;) {
    const r = reader.readSeqInto(orh, outDst, BigInt(w));
    if (isOk(r)) return r;
    if (isGone(r)) {
      w = Number(r.oldestSeq); // lagged the ring — jump forward
      continue;
    }
    assert(!(r && "closed" in r), `output seq ${w} unexpectedly Closed`);
    if (Date.now() > deadline) throw new Error(`timeout waiting for output seq ${w}`);
    await sleep(2);
  }
};

// --- 2: round-trip byte-identity vs the raw12p ring + source identity ---------
{
  // Collect raw12p source frames by deviceTimestamp as they arrive (FIFO), so we
  // can byte-verify each compressed output against its exact source bytes.
  const srcByTs = new Map<string, { bytes: Buffer; systemTimestamp?: bigint }>();
  let srcWant = 1;
  const drainSrc = () => {
    for (let i = 0; i < 64; i++) {
      const r = reader.readSeqInto(srh, srcDst, BigInt(srcWant));
      if (isGone(r)) { srcWant = Number(r.oldestSeq); continue; }
      if (!isOk(r)) break;
      const ts = r.meta.deviceTimestamp;
      if (typeof ts === "bigint") {
        const activeBytes = r.width * r.height * (unpacked ? CH * BPE : 1);
        assert.equal(activeBytes, bytesPerFrame, "source active byte count");
        srcByTs.set(ts.toString(), {
          bytes: Buffer.from(new Uint8Array(srcDst, 0, activeBytes)),
          systemTimestamp: r.meta.systemTimestamp,
        });
      }
      srcWant += 1;
    }
  };

  let matched = 0;
  for (let want = 1; want <= N; want++) {
    const r = await readOut(want);
    assert.equal(r.width, unpacked ? W : rowBytes, "forwarded source width");
    assert.equal(r.height, rows, "forwarded source height (packed rows)");
    assert(typeof r.bytes === "number" && r.bytes > 0, "okResult.bytes = blob length");
    const blob = Buffer.from(outDst, 0, r.bytes!);
    const plain = inflateSync(blob);
    assert.equal(plain.length, bytesPerFrame,
      `frame ${want} decompresses to the source byte count`);
    // Byte-identity against the raw12p ring at the same deviceTimestamp.
    drainSrc();
    const ts = r.meta.deviceTimestamp;
    if (typeof ts === "bigint") {
      const source = srcByTs.get(ts.toString());
      if (source) {
        assert(plain.equals(source.bytes), `frame ${want} matches the source bytes`);
        assert.equal(r.meta.systemTimestamp, source.systemTimestamp, "forwarded source system time");
        matched++;
      }
    }
  }
  assert(matched >= 1, `at least one output frame byte-verified vs the raw ring (matched=${matched})`);
  console.log(`32-compress: round-trip byte-identity over ${N} frames via the ${kind} tap (${matched} byte-verified) OK.`);
}

// --- 3: /zlib advert suffix + topology row + meter probe ----------------------
{
  const outEntry = P.list().find((e) => e.id === OUT);
  assert(outEntry, "output pipe listed");
  assert.equal(outEntry!.spec.pixelFormat, `${pixelFormat}/zlib`,
    "output advert pixelFormat carries the /zlib suffix");

  const row = T.report().find((n) => n.id === OUT);
  assert(row, "compress pipe appears in Topology.report()");
  assert.equal(row!.kind, "compress", "topology kind == compress");
  assert(row!.inputs.some((i) => i.from === SRC),
    "topology input edge == the raw12p source pipe");
  assert(
    (row!.output?.pixelFormat ?? "").includes("/zlib"),
    "topology output format carries /zlib",
  );

  const probe = brickStats(OUT);
  assert(probe && probe.inputs.frame.count >= N,
    `meter probe reports sane ingest count (>= ${N})`);
  console.log("32-compress: /zlib advert + compress topology row + meter probe OK.");
}

// --- 3b: drop-path accounting — meter faithfully counts Leaky-tap sheds -------
// The compress runner reads its raw12p source through a LEAKY (latest-wins) tap:
// if the runner falls behind the capture thread, intermediate frames are shed on
// the capture-thread fan-out and metered as OwnedFrame.seq-gap drops
// (CompressRunner::run → meter_.drop(gap)). We pin the accounting invariant this
// maintains: for a CONTIGUOUS window of delivered output frames, the meter's
// drop DELTA equals the ACTUAL source-seq holes between consecutively delivered
// frames — i.e. published(source span) == delivered + drops. A metering
// regression (an unmetered shed) would break the equality.
//
// LIMITATION (honest): deterministic OVERLOAD is NOT reachable in a hardware-
// free test. The runner (per-frame zlib on a 512x512 fake frame, ~2 ms, ~5%
// util) outpaces the ~24 fps fake camera ~20x, so the seq-gap branch stays
// dormant and drops are 0 in practice. This test therefore validates the
// zero-shed steady state tightly (contiguous source coverage + meter agreement +
// input==output) and asserts the balance equation generally (it also holds, and
// is checked, should any shed ever occur); the seq-gap arithmetic itself is
// unit-covered by test 33's pending drop-oldest metering.
{
  // Continuously drain the source ring → deviceTimestamp -> source seq (identity
  // map). Depth-16 ring @24fps buffers ~660 ms; draining every few ms never lags.
  const tsToSrcSeq = new Map<string, number>();
  let srcSeqCursor = 1;
  const drainSrc = () => {
    for (let i = 0; i < 128; i++) {
      const r = reader.readSeqInto(srh, srcDst, BigInt(srcSeqCursor));
      if (isGone(r)) { srcSeqCursor = Number(r.oldestSeq); continue; }
      if (!isOk(r)) break;
      const ts = r.meta.deviceTimestamp;
      if (typeof ts === "bigint") tsToSrcSeq.set(ts.toString(), srcSeqCursor);
      srcSeqCursor += 1;
    }
  };

  // Wait for a SPECIFIC output seq without jumping (a Gone here means our reader
  // lagged the output ring — unexpected at this cadence, so fail loudly rather
  // than silently miscount the window).
  const readOutExact = async (want: number): Promise<Ok> => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const r = reader.readSeqInto(orh, outDst, BigInt(want));
      if (isOk(r)) return r;
      assert(!isGone(r), `output reader lagged the ring at seq ${want}`);
      assert(!(r && "closed" in r), `output seq ${want} unexpectedly Closed`);
      if (Date.now() > deadline) throw new Error(`timeout waiting for output seq ${want}`);
      drainSrc();
      await sleep(2);
    }
  };

  // Warm up to steady state, keeping the source map fresh.
  for (let i = 0; i < 10; i++) { drainSrc(); await sleep(20); }

  // Bracket the window on the meter.
  const m0 = brickStats(OUT)!;
  const e0 = m0.inputs.frame.count;                 // emit==ingest; use as seq base
  const d0 = (m0 as unknown as { dropTotal: number }).dropTotal;

  // Collect a CONTIGUOUS run of output frames, recording each one's source seq
  // via its forwarded deviceTimestamp; drain the source alongside so no source
  // seq is overwritten before we map it.
  const WINDOW = 20;
  const startOut = e0 + 1;
  const srcSeqs: number[] = [];
  for (let k = 0; k < WINDOW; k++) {
    const r = await readOutExact(startOut + k);
    drainSrc();
    const ts = r.meta.deviceTimestamp;
    const s = typeof ts === "bigint" ? tsToSrcSeq.get(ts.toString()) : undefined;
    assert(s !== undefined, `output frame ${startOut + k} maps to a known source frame`);
    srcSeqs.push(s!);
  }
  drainSrc();
  const m1 = brickStats(OUT)!;
  const d1 = (m1 as unknown as { dropTotal: number }).dropTotal;

  // Ordering preserved: source seqs strictly increasing across delivered frames.
  for (let i = 1; i < srcSeqs.length; i++)
    assert(srcSeqs[i]! > srcSeqs[i - 1]!, "delivered output frames carry strictly increasing source seqs");

  // ACTUAL source-seq holes between consecutively delivered output frames.
  const observedGaps = srcSeqs[srcSeqs.length - 1]! - srcSeqs[0]! - (srcSeqs.length - 1);
  const meteredDrops = d1 - d0;
  // Accounting balance: the meter's drop delta accounts for EXACTLY the frames
  // the Leaky tap shed within the window (0 in steady state — contiguous
  // coverage; ≥observedGaps if the runner ever fell behind).
  assert(meteredDrops >= observedGaps,
    `meter drop-delta (${meteredDrops}) covers the observed Leaky-tap sheds (${observedGaps})`);
  assert.equal(observedGaps, 0,
    "steady state: delivered frames cover a CONTIGUOUS source span (no unmetered holes)");
  assert.equal(meteredDrops, 0, "steady state: meter agrees — zero sheds within the window");
  // published(source span covered) == delivered + drops.
  const publishedSpan = srcSeqs[srcSeqs.length - 1]! - srcSeqs[0]! + 1;
  assert.equal(publishedSpan, WINDOW + observedGaps,
    "balance: published source span == delivered + drops");
  // No silent loss between ingest and emit across the whole run.
  assert.equal(m1.inputs.frame.count, (m1 as unknown as { outputs: { shm: { count: number } } }).outputs.shm.count,
    "every ingested frame is emitted (input count == output count)");
  console.log(`32-compress: drop-path accounting balanced — delivered=${WINDOW} drops=${meteredDrops} span=${publishedSpan} (published == delivered + drops; overload dormant, see comment) OK.`);
}

// Replacing an active packed source closes the old tap. The compressor reports
// the lost source and requires reattachment instead of waiting on an orphan.
assert.equal(A.attachBrick(kind, SRC, { camera }), true);
{
  const deadline = Date.now() + 3000;
  for (;;) {
    const report = Topology.report().find((row) => row.id === OUT);
    if (report?.state === "failed") {
      assert.match(report.error ?? "", /source .* detached/);
      break;
    }
    assert.ok(Date.now() < deadline, "compressor reports detached source");
    await sleep(10);
  }
}

// --- 4: detach tears down cleanly → natural exit ------------------------------
reader.close(orh);
reader.close(srh);
assert.equal(A.detachBrick(OUT), true, "detach removes the binding");
assert.equal(A.detachBrick(OUT), false, "detach is idempotent");
assert.equal(brickStats(OUT), undefined, "detached id absent from registry");
A.detachBrick(SRC);
P.disconnect(OUT);
P.close(OUT);
P.drop(OUT);
P.disconnect(SRC);
P.close(SRC);
P.drop(SRC);
camera.release?.();
cleanup();
console.log("32-compress-pipe: orderly teardown complete — exiting naturally.");
