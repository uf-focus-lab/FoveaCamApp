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

describe("ExposureJoin", () => {
  function join() {
    const posted: MotionExposureRecord[] = [];
    const j = new ExposureJoin({ streams: { L: "left", R: "right/raw" }, post: r => posted.push(r) });
    return { j, posted };
  }
  const frame = (stream: string, seq: number, tNs: bigint) => ({ stream, seq, tNs, logTimeNs: tNs + 7n });

  it("pairs each eye with the frame captured at its strobe, either order", () => {
    const { j, posted } = join();
    const r = record(1, 1000n);
    j.addFrame(frame("left", 11, r.left!.riseNs! + 200_000n), 0n);
    j.addRecord(r, 0n);
    j.addFrame(frame("right/raw", 21, r.right!.riseNs! - 300_000n), 0n);
    expect(posted.map(p => [p.stream, p.sequence, p.logTime])).toEqual([
      ["left", 11, r.left!.riseNs! + 200_007n],
      ["right", 21, r.right!.riseNs! - 299_993n],
    ]);
    expect(j.streams).toEqual(["left", "right/raw"]);
  });

  it("matches the nearest of several frames and leaves the rest", () => {
    const { j, posted } = join();
    const r = record(1, 1000n, ["L"]);
    j.addFrame(frame("left", 1, r.left!.riseNs! - 900_000n), 0n);
    j.addFrame(frame("left", 2, r.left!.riseNs! + 50_000n), 0n);
    j.addRecord(r, 0n);
    expect(posted.map(p => p.sequence)).toEqual([2]);
  });

  it("ignores frames from other streams and frames out of tolerance", () => {
    const { j, posted } = join();
    const r = record(1, 1000n, ["L"]);
    j.addFrame(frame("center", 1, r.left!.riseNs!), 0n);
    j.addFrame(frame("right/raw", 2, r.left!.riseNs!), 0n);
    j.addFrame(frame("left", 3, r.left!.riseNs! + 2_000_000n), 0n);
    j.addRecord(r, 0n);
    expect(posted).toEqual([]);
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
    j.addFrame(frame("left", 1, 0n), 0n);
    j.flush(0n, true);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ status: "Timeout", sequence: UNMATCHED_SEQUENCE, logTime: 0n });
  });

  it("forgets stale frames", () => {
    const { j, posted } = join();
    const r = record(1, 1000n, ["L"]);
    j.addFrame(frame("left", 1, r.left!.riseNs!), 0n);
    j.flush(1_000_000_000n);
    j.addRecord(r, 1_000_000_000n);
    expect(posted).toEqual([]);
  });
});
