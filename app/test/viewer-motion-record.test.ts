import { expect, it } from "vitest";
import { fromMotionRecords } from "@src/viewer/motion-reader";
import type { FoveaChannel, MotionExposureRecord } from "@src/viewer/motion-record";

const raw = (id: number, topic: string): FoveaChannel => ({
  id, topic, messageEncoding: "x-fovea-raw", metadata: { pixelFormat: "Mono8" },
});
const channels = [raw(0, "center"), raw(1, "left"), raw(2, "right")];

function record(overrides: Partial<MotionExposureRecord>): MotionExposureRecord {
  return {
    exposureId: 1, stream: "left", logTime: 1_000n, sequence: 0, targetId: "A", status: "Ok",
    triggerNs: 900n, releaseNs: 950n, strobe: { riseNs: 905n, fallNs: 948n },
    segments: [{ startNs: 800n, durationNs: 150, p0: { x: 0, y: 0 }, p1: { x: 1, y: 0 }, p2: { x: 2, y: 0 }, p3: { x: 3, y: 0 } }],
    intended: { angles: { x: 0.01, y: -0.02 }, volts: { x: 1.5, y: 2.5 } },
    calibrationId: "cal-7", profile: "lifted", trackUpdates: [4],
    ...overrides,
  };
}

it("builds target tracks and per-frame exposures from exposure records", () => {
  const records = [
    record({ exposureId: 1, stream: "left", logTime: 1_000n, sequence: 0 }),
    record({ exposureId: 1, stream: "right", logTime: 1_040n, sequence: 0 }),
    record({ exposureId: 2, stream: "left", logTime: 2_000n, sequence: 1 }),
    record({ exposureId: 3, stream: "right", logTime: 3_000n, sequence: 1, status: "Late" }),
    record({ exposureId: 4, stream: "left", logTime: 4_000n, sequence: 2, targetId: null }),
  ];
  const { tracks, exposures } = fromMotionRecords(records, channels, new Map([["A", "Ring"]]));

  expect(tracks.map(track => [track.channel.topic, track.channel.id, track.raw.topic, track.channel.metadata])).toEqual([
    ["fovea/A/left", 3, "left", { pixelFormat: "Mono8", targetId: "A", targetLabel: "Ring", eye: "left" }],
    ["fovea/A/right", 4, "right", { pixelFormat: "Mono8", targetId: "A", targetLabel: "Ring", eye: "right" }],
  ]);
  expect(tracks[0]!.frames).toEqual([
    { logTime: 1_000n, sequence: 0, availableAt: 1_040n, stereo: true },
    { logTime: 2_000n, sequence: 1, availableAt: 2_000n, stereo: false },
  ]);
  expect(tracks[1]!.frames).toEqual([{ logTime: 1_040n, sequence: 0, availableAt: 1_040n, stereo: true }]);
  expect(tracks.every(track => track.intervals === undefined)).toBe(true);

  expect(exposures.map(exposure => [exposure.stream, exposure.logTime, exposure.status, exposure.stereo])).toEqual([
    ["left", 1_000n, "Ok", true],
    ["right", 1_040n, "Ok", true],
    ["left", 2_000n, "Ok", false],
    ["right", 3_000n, "Late", false],
    ["left", 4_000n, "Ok", false],
  ]);
  expect(exposures[0]).toEqual({
    stream: "left", logTime: 1_000n, sequence: 0, targetId: "A", stereo: true, status: "Ok",
    triggerNs: 900n, releaseNs: 950n, strobe: { riseNs: 905n, fallNs: 948n },
    segments: records[0]!.segments, intended: records[0]!.intended,
    calibrationId: "cal-7", profile: "lifted", trackUpdates: [4],
  });
});
