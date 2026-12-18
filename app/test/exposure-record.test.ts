// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Motion exposure records → the recording's per-eye exposure records: the
// split, host-time segments, JSON encoding, and the join with recorded frames.

import { describe, expect, it } from "vitest";
import type { ExposureEye } from "core/Motion";
import type { MotionExposureRecord } from "@src/viewer/motion-record";
import {
  captureWindow,
  ExposureJoin,
  UNMATCHED_SEQUENCE,
  encodeExposureRecord,
  eyeExposures,
} from "@orchestrator/exposure-record";
import { exposureRecord } from "./helpers/fake-device";

const OFFSET_NS = 5_000_000n;

function eye(riseUs: bigint, overrides: Partial<ExposureEye> = {}): ExposureEye {
  return {
    riseUs,
    riseNs: riseUs * 1000n + OFFSET_NS,
    fallUs: riseUs + 500n,
    fallNs: (riseUs + 500n) * 1000n + OFFSET_NS,
    segments: [
      { seq: 7, tUs: riseUs - 100n, durationUs: 250, p0: { x: 0, y: 0 }, p1: { x: 1, y: 0 }, p2: { x: 2, y: 0 }, p3: { x: 3, y: 0 } },
    ],
    mirror: [],
    lagUs: 100,
    intended: { angles: { x: 0.1, y: 0.2 }, volts: { x: 1, y: 2 } },
    trackUpdates: [4],
    ...overrides,
  } as ExposureEye;
}

const record = (id: number, triggerUs: bigint, cameras: Array<"C" | "L" | "R"> = ["L", "R"]) =>
  exposureRecord({
    id,
    cameras,
    triggerUs,
    triggerNs: triggerUs * 1000n + OFFSET_NS,
    releaseUs: triggerUs + 600n,
    releaseNs: (triggerUs + 600n) * 1000n + OFFSET_NS,
    visitId: 9,
    left: cameras.includes("L") ? eye(triggerUs + 10n) : null,
    right: cameras.includes("R") ? eye(triggerUs + 12n) : null,
  });

describe("eyeExposures", () => {
  it("splits one record per named eye in the viewer's shape", () => {
    const [left, right] = eyeExposures(record(3, 1000n));
    expect(left).toMatchObject({
      eye: "L",
      stream: "left",
      exposureId: 3,
      targetId: "9",
      status: "Ok",
      triggerNs: 1000n * 1000n + OFFSET_NS,
      strobe: { riseNs: 1010n * 1000n + OFFSET_NS, fallNs: 1510n * 1000n + OFFSET_NS },
      intended: { angles: { x: 0.1, y: 0.2 }, volts: { x: 1, y: 2 } },
      calibrationId: "cal",
      profile: "baseline",
      trackUpdates: [4],
    });
    expect(right!.stream).toBe("right");
    expect(eyeExposures(record(4, 1000n, ["C", "L"])).map(e => e.eye)).toEqual(["L"]);
  });

  it("places command segments on the host clock", () => {
    const [left] = eyeExposures(record(3, 1000n));
    expect(left!.segments).toEqual([
      { startNs: 910n * 1000n + OFFSET_NS, durationNs: 250_000, p0: { x: 0, y: 0 }, p1: { x: 1, y: 0 }, p2: { x: 2, y: 0 }, p3: { x: 3, y: 0 } },
    ]);
  });

  it("keeps a timed-out eye without strobe or segments", () => {
    const timeout = exposureRecord({ status: "Timeout", cameras: ["L"], triggerNs: null, left: null });
    const [left] = eyeExposures(timeout);
    expect(left).toMatchObject({ status: "Timeout", strobe: { riseNs: null, fallNs: null }, segments: [], intended: null });
    expect(left!.anchorNs).toBeNull();
  });

  it("encodes bigints as decimal strings", () => {
    const encoded = JSON.parse(encodeExposureRecord({ logTime: 12345678901234567890n, sequence: 1 } as unknown as MotionExposureRecord));
    expect(encoded).toEqual({ logTime: "12345678901234567890", sequence: 1 });
  });
});

/** A triggered run: exposure i rises at 10 ms * i on the host clock with a
 *  2 ms pulse; its frame is stamped `offsetUs(i)` after the rise. */
function run(count: number, opts: { cameras?: Array<"L" | "R">; pulseUs?: number } = {}) {
  const pulseUs = opts.pulseUs ?? 2000;
  const cameras = opts.cameras ?? ["L", "R"];
  const riseNs = (i: number) => 1_000_000_000n + BigInt(i) * 10_000_000n;
  const strobe = (i: number) => {
    const riseUs = (riseNs(i) - OFFSET_NS) / 1000n;
    return eye(riseUs, { fallUs: riseUs + BigInt(pulseUs), fallNs: riseNs(i) + BigInt(pulseUs) * 1000n });
  };
  const records = Array.from({ length: count }, (_, i) =>
    exposureRecord({
      id: i + 1,
      frameId: i + 1,
      cameras,
      pulseUs,
      triggerUs: (riseNs(i) - OFFSET_NS) / 1000n - 5n,
      triggerNs: riseNs(i) - 5_000n,
      releaseNs: riseNs(i) + BigInt(pulseUs) * 1000n,
      left: cameras.includes("L") ? strobe(i) : null,
      right: cameras.includes("R") ? strobe(i) : null,
    }),
  );
  return { records, riseNs };
}

/** Frame stamp offsets the rig measured after strobe rise: L 1,572-1,958 µs,
 *  R 1,710-1,959 µs. */
const RIG_L = (i: number) => 1_572_000n + BigInt((i * 7919) % 387) * 1000n;
const RIG_R = (i: number) => 1_710_000n + BigInt((i * 104729) % 250) * 1000n;

describe("ExposureJoin", () => {
  function join(streams: { L?: string; R?: string } = { L: "left", R: "right/raw" }) {
    const posted: MotionExposureRecord[] = [];
    const slips: string[] = [];
    const j = new ExposureJoin({ streams, post: r => posted.push(r), onSlip: (eye, d) => slips.push(`${eye}: ${d}`) });
    const of = (stream: "left" | "right") =>
      posted.filter(p => p.stream === stream).sort((a, b) => a.exposureId - b.exposureId).map(p => [p.exposureId, p.sequence]);
    return { j, posted, slips, of };
  }
  const frame = (stream: string, seq: number, tNs: bigint) => ({ stream, seq, tNs, logTimeNs: tNs + 7n });

  it("pairs a run with the rig's frame stamp offsets one to one", () => {
    const { j, slips, of } = join();
    const { records, riseNs } = run(300);
    records.forEach((r, i) => {
      j.addRecord(r, 0n);
      if (i % 4 === 3)
        for (let k = i - 3; k <= i; k++) {
          j.addFrame(frame("left", 1000 + k, riseNs(k) + RIG_L(k)), 0n);
          j.addFrame(frame("right/raw", 70 + k, riseNs(k) + RIG_R(k)), 0n);
        }
    });
    expect(of("left")).toEqual(records.map((_, i) => [i + 1, 1000 + i]));
    expect(of("right")).toEqual(records.map((_, i) => [i + 1, 70 + i]));
    expect(slips).toEqual([]);
  });

  it("pairs frames that arrive before their exposures", () => {
    const { j, of } = join({ L: "left" });
    const { records, riseNs } = run(5, { cameras: ["L"] });
    records.forEach((_, i) => j.addFrame(frame("left", 40 + i, riseNs(i) + RIG_L(i)), 0n));
    records.forEach(r => j.addRecord(r, 0n));
    expect(of("left")).toEqual([[1, 40], [2, 41], [3, 42], [4, 43], [5, 44]]);
  });

  it("writes an exposure whose frame was dropped unmatched and keeps the rest in step", () => {
    const { j, slips, of } = join({ L: "left" });
    const { records, riseNs } = run(12, { cameras: ["L"] });
    records.forEach(r => j.addRecord(r, 0n));
    records.forEach((_, i) => {
      if (i !== 5 && i !== 9) j.addFrame(frame("left", 200 + i, riseNs(i) + RIG_L(i)), 0n);
    });
    j.flush(0n, true);
    expect(of("left")).toEqual(records.map((_, i) => [i + 1, i === 5 || i === 9 ? UNMATCHED_SEQUENCE : 200 + i]));
    expect(slips).toEqual([]);
  });

  it("skips a failed exposure that made no frame", () => {
    const { j, slips, of } = join({ L: "left" });
    const { records, riseNs } = run(8, { cameras: ["L"] });
    records[3] = { ...records[3]!, status: "Timeout", left: null };
    records.forEach(r => j.addRecord(r, 0n));
    let seq = 10;
    records.forEach((_, i) => {
      if (i !== 3) j.addFrame(frame("left", seq++, riseNs(i) + RIG_L(i)), 0n);
    });
    j.flush(0n, true);
    expect(of("left")).toEqual([[1, 10], [2, 11], [3, 12], [4, UNMATCHED_SEQUENCE], [5, 13], [6, 14], [7, 15], [8, 16]]);
    expect(slips).toEqual([]);
  });

  it("posts skipped visits at once and keeps the frames in step", () => {
    const { j, slips, of } = join({ L: "left" });
    const { records, riseNs } = run(8, { cameras: ["L"] });
    for (const i of [2, 3, 5]) records[i] = { ...records[i]!, status: "Skipped", reason: "deadline", triggerNs: null, left: null };
    records.forEach(r => j.addRecord(r, 0n));
    let seq = 10;
    records.forEach((_, i) => {
      if (![2, 3, 5].includes(i)) j.addFrame(frame("left", seq++, riseNs(i) + RIG_L(i)), 0n);
    });
    expect(of("left")).toEqual([[1, 10], [2, 11], [3, UNMATCHED_SEQUENCE], [4, UNMATCHED_SEQUENCE], [5, 12],
      [6, UNMATCHED_SEQUENCE], [7, 13], [8, 14]]);
    expect(slips).toEqual([]);
  });

  it("keeps the frame of a failed exposure that still exposed", () => {
    const { j, slips, of } = join({ L: "left" });
    const { records, riseNs } = run(6, { cameras: ["L"] });
    records[2] = { ...records[2]!, status: "Timeout", left: null };
    records.forEach(r => j.addRecord(r, 0n));
    records.forEach((_, i) => j.addFrame(frame("left", 10 + i, riseNs(i) + RIG_L(i)), 0n));
    j.flush(0n, true);
    expect(of("left")).toEqual([[1, 10], [2, 11], [3, 12], [4, 13], [5, 14], [6, 15]]);
    expect(slips).toEqual([]);
  });

  it("drops the untriggered frames a stream starts with", () => {
    const { j, slips, of } = join({ L: "left" });
    const { records, riseNs } = run(6, { cameras: ["L"] });
    for (let k = 0; k < 5; k++) j.addFrame(frame("left", k, riseNs(0) - 50_000_000n + BigInt(k) * 7_000_000n), 0n);
    records.forEach((r, i) => {
      j.addRecord(r, 0n);
      j.addFrame(frame("left", 5 + i, riseNs(i) + RIG_L(i)), 0n);
    });
    j.flush(0n, true);
    expect(of("left")).toEqual(records.map((_, i) => [i + 1, 5 + i]));
    expect(slips).toEqual([]);
  });

  it("reports a slip and re-anchors when an extra frame shifts the counter", () => {
    const { j, slips, of } = join({ L: "left" });
    const { records, riseNs } = run(10, { cameras: ["L"] });
    records.forEach(r => j.addRecord(r, 0n));
    let seq = 300;
    records.forEach((_, i) => {
      if (i === 4) j.addFrame(frame("left", seq++, riseNs(i) - 4_000_000n), 0n);
      j.addFrame(frame("left", seq++, riseNs(i) + RIG_L(i)), 0n);
    });
    j.flush(0n, true);
    expect(of("left")).toEqual(records.map((_, i) => [i + 1, i < 4 ? 300 + i : 301 + i]));
    expect(slips).toHaveLength(1);
    expect(slips[0]).toMatch(/^L: frame counter moved by 1/);
  });

  it("never pairs a frame stamped outside the strobe", () => {
    const { j, of } = join({ L: "left" });
    const { records, riseNs } = run(3, { cameras: ["L"] });
    records.forEach(r => j.addRecord(r, 0n));
    records.forEach((_, i) => j.addFrame(frame("left", i, riseNs(i) + 4_100_000n), 0n));
    j.flush(0n, true);
    expect(of("left")).toEqual([[1, -1], [2, -1], [3, -1]]);
  });

  it("derives the capture window from the pulse width", () => {
    const [left] = eyeExposures(run(1, { cameras: ["L"], pulseUs: 500 }).records[0]!);
    const rise = left!.strobe.riseNs!;
    expect(captureWindow(left!)).toEqual([rise, rise + 1_000_000n]);
    expect(captureWindow({ strobe: { riseNs: rise, fallNs: null }, pulseNs: 300_000n })).toEqual([rise, rise + 600_000n]);
    expect(captureWindow({ strobe: { riseNs: null, fallNs: null }, pulseNs: 300_000n })).toBeNull();
  });

  it("posts an exposure that met no frame once its hold expires", () => {
    const { j, posted } = join();
    j.addRecord(record(1, 1000n, ["L"]), 0n);
    j.flush(999_999_999n);
    expect(posted).toEqual([]);
    j.flush(1_000_000_000n);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ sequence: UNMATCHED_SEQUENCE, logTime: 1000n * 1000n + OFFSET_NS });
  });

  it("posts a timed-out exposure unmatched", () => {
    const { j, posted } = join();
    j.addRecord(exposureRecord({ status: "Timeout", cameras: ["L"], triggerNs: null, left: null }), 0n);
    j.flush(0n, true);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ status: "Timeout", sequence: UNMATCHED_SEQUENCE, logTime: 0n });
  });

  it("posts exposures of an eye without a recorded stream at once, unmatched", () => {
    const { j, posted } = join({ L: "left" });
    j.addRecord(record(1, 1000n, ["R"]), 0n);
    expect(posted.map(p => [p.stream, p.sequence])).toEqual([["right", -1]]);
  });

  it("forgets frames that never met an exposure and ignores other streams", () => {
    const { j, posted } = join();
    expect(j.streams).toEqual(["left", "right/raw"]);
    const r = record(1, 1000n, ["L"]);
    j.addFrame(frame("center", 1, r.left!.riseNs!), 0n);
    j.addFrame(frame("left", 1, r.left!.riseNs!), 0n);
    j.flush(1_000_000_000n);
    j.addRecord(r, 1_000_000_000n);
    expect(posted).toEqual([]);
  });
});
