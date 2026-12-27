// A format-4 recording written with the recorder's own record encoding: target
// tracks, lifetimes, paired stereo frames and footprints come from the exposure
// records, the roster and the recorded calibration.

import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McapWriter } from "@mcap/core";
import { afterAll, describe, expect, it } from "vitest";
import type { ExposureRecord } from "core/Motion";
import { encodeExposureRecord, eyeExposures } from "@lib/exposure-record";
import { openFovea } from "@src/viewer/source";
import { createPlayer, nullMeter } from "@src/viewer/player";
import { D_PER_VOLT } from "@src/viewer/recorded-calibration";
import { RECORDING_FORMAT_KEY, RECORDING_FORMAT_VERSION, type MotionExposureRecord } from "@src/viewer/motion-record";
import {
  CALIBRATION_TOPIC,
  EXPOSURE_TOPIC,
  SESSION_METADATA_NAME,
  SETTINGS_TOPIC,
  TARGETS_TOPIC,
  type RecordedCalibration,
  type RecordedEyeCalibration,
  type RecordedRoster,
} from "../../docs/schema/fovea";

const roots: string[] = [];
afterAll(() => Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))));

const MS = 1_000_000n;
const RAD_PER_VOLT = 0.01;
const PX_PER_RAD = 1000;

/** Volts to angle with a fixed gain; the homography translates a frame by
 *  (50, 40) px plus the angle in wide pixels. */
const EYE: RecordedEyeCalibration = {
  v2a: { x: [0, 0, 0, 0, 0, 0, 0, RAD_PER_VOLT, 0, 0], y: [0, 0, 0, 0, 0, 0, 0, 0, RAD_PER_VOLT, 0] },
  drift: { x: 0, y: 0 },
  a2h: {
    expansions: ["x", "y", ""],
    parameters: {
      0: [0, 0, 1], 1: [0, 0, 0], 2: [PX_PER_RAD, 0, 50],
      3: [0, 0, 0], 4: [0, 0, 1], 5: [0, PX_PER_RAD, 40],
      6: [0, 0, 0], 7: [0, 0, 0], 8: [0, 0, 1],
    },
  },
};
const CALIBRATION: RecordedCalibration = { id: "cal-1", left: EYE, right: EYE };

function eye(riseMs: bigint, angle: number) {
  const volts = angle / RAD_PER_VOLT;
  return {
    riseUs: riseMs * 1000n, fallUs: riseMs * 1000n + 2000n, riseNs: riseMs * MS, fallNs: riseMs * MS + 2n * MS,
    seqAtRise: 0, seqAtFall: 1, atRise: { x: 0, y: 0 }, atFall: { x: 0, y: 0 },
    segments: [{
      seq: 0, tUs: riseMs * 1000n - 1000n, durationUs: 3000,
      p0: { x: 0, y: 0 }, p1: { x: 0, y: 0 }, p2: { x: volts * D_PER_VOLT, y: 0 }, p3: { x: volts * D_PER_VOLT, y: 0 },
    }],
    mirror: [], lagUs: { x: 0, y: 0 },
    intended: { angles: { x: angle, y: 0 }, volts: { x: volts, y: 0 } },
    trackUpdates: [3],
  };
}

function exposure(id: number, cameras: ("L" | "R")[], riseMs: bigint, status = "Ok"): ExposureRecord {
  return {
    id, frameId: id, status, cameras, origin: "visit", visitId: 7, requestId: null,
    triggerUs: riseMs * 1000n, releaseUs: riseMs * 1000n + 2000n, triggerNs: riseMs * MS, releaseNs: riseMs * MS + 2n * MS,
    plannedOpenUs: riseMs * 1000n, pulseUs: 2000, maxLateWriteUs: 0, calibrationId: CALIBRATION.id, profile: "lifted",
    modelCheck: null,
    left: cameras.includes("L") ? eye(riseMs, 0.01) : null,
    right: cameras.includes("R") ? eye(riseMs, 0.02) : null,
  } as unknown as ExposureRecord;
}

/** What the recorder posts once each eye met its frame (`null`: unmatched). */
function recorded(record: ExposureRecord, frames: Record<"left" | "right", [sequence: number, logTime: bigint] | null>): MotionExposureRecord[] {
  return eyeExposures(record).map(({ eye: _eye, anchorNs: _anchor, pulseNs: _pulse, ...rest }) => {
    const frame = frames[rest.stream];
    return { ...rest, sequence: frame?.[0] ?? -1, logTime: frame?.[1] ?? rest.triggerNs ?? 0n };
  });
}

const RECORDS = [
  ...recorded(exposure(1, ["L", "R"], 10n), { left: [0, 11n * MS], right: [0, 12n * MS] }),
  ...recorded(exposure(2, ["L"], 30n), { left: [1, 31n * MS], right: null }),
  ...recorded(exposure(3, ["L", "R"], 50n, "Late"), { left: [2, 51n * MS], right: [1, 51n * MS] }),
  ...recorded(exposure(4, ["R"], 70n), { left: null, right: null }),
];

const ROSTERS: [bigint, RecordedRoster][] = [
  [5n * MS, { targets: [{ id: "7", label: "Ring" }] }],
  [40n * MS, { targets: [{ id: "7", label: "Ring", eyes: "L" }] }],
  [60n * MS, { targets: [] }],
];

async function writeRecording(settings: boolean): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "foveacam-format4-"));
  roots.push(dir);
  const path = join(dir, "recording.fcap");
  const file = await open(path, "w");
  let position = 0n;
  const writer = new McapWriter({
    writable: {
      async write(data) {
        await file.writeFile(data);
        position += BigInt(data.byteLength);
      },
      position: () => position,
    },
  });
  const encoder = new TextEncoder();
  await writer.start({ profile: "fovea", library: "format-4 fixture" });
  const schemaId = await writer.registerSchema({ name: "fixture", encoding: "jsonschema", data: encoder.encode("{}") });
  const channel = (topic: string, messageEncoding: string, metadata: Record<string, string> = {}) =>
    writer.registerChannel({ topic, schemaId, messageEncoding, metadata: new Map(Object.entries(metadata)) });
  const frameMeta = { width: "100", height: "80", pixelFormat: "Mono8" };
  const ids = {
    center: await channel("center", "x-fovea-raw", frameMeta),
    left: await channel("left", "x-fovea-raw", frameMeta),
    right: await channel("right", "x-fovea-raw", frameMeta),
    exposures: await channel(EXPOSURE_TOPIC, "json"),
    calibrations: await channel(CALIBRATION_TOPIC, "json"),
    targets: await channel(TARGETS_TOPIC, "json"),
  };
  const settingsId = settings ? await channel(SETTINGS_TOPIC, "json") : null;
  const messages: { channelId: number; sequence: number; logTime: bigint; data: Uint8Array }[] = [];
  const json = (channelId: number, logTime: bigint, text: string) =>
    messages.push({ channelId, sequence: 0, logTime, data: encoder.encode(text) });
  for (const [stream, sequence, logTime] of [
    ["center", 0, 1n * MS], ["left", 0, 11n * MS], ["right", 0, 12n * MS], ["left", 1, 31n * MS],
    ["left", 2, 51n * MS], ["right", 1, 51n * MS], ["center", 1, 80n * MS],
  ] as const) messages.push({ channelId: ids[stream], sequence, logTime, data: new Uint8Array([sequence]) });
  json(ids.calibrations, 2n * MS, JSON.stringify(CALIBRATION));
  for (const [at, roster] of ROSTERS) json(ids.targets, at, JSON.stringify(roster));
  for (const record of RECORDS) json(ids.exposures, record.logTime, encodeExposureRecord(record));
  // The first is logged after the first frame, though it says when it was in force.
  if (settingsId !== null) for (const [at, change] of [
    [2n, { rev: 4, atSteadyNs: "0", set: { gains: { kp: 0.5 }, bbox: { x: 0, y: 0, width: 1, height: 1 } } }],
    [35n, { rev: 5, by: "operator", atSteadyNs: String(35n * MS), set: { gains: { kp: 1 } } }],
  ] as const) json(settingsId, at * MS, JSON.stringify(change));
  messages.sort((a, b) => a.logTime < b.logTime ? -1 : a.logTime > b.logTime ? 1 : 0);
  for (const message of messages) await writer.addMessage({ ...message, publishTime: message.logTime });
  await writer.addMetadata({
    name: SESSION_METADATA_NAME,
    metadata: new Map([[RECORDING_FORMAT_KEY, RECORDING_FORMAT_VERSION], ["bindingRevision", "3"], ["bindingReassigned", "0"]]),
  });
  await writer.end();
  await file.close();
  return path;
}

describe.each([["without", false], ["with", true]])("format-4 recording %s settings", async (_, settings) => {
  const path = await writeRecording(settings);

  it("places successful exposures on target tracks and pairs stereo frames", async () => {
    const source = await openFovea(path, { groupVisits: true });
    const tracks = source.channels.filter(channel => channel.topic.startsWith("fovea/"));
    expect(tracks.map(channel => [channel.topic, channel.metadata.targetLabel, channel.metadata.eye])).toEqual([
      ["fovea/7/left", "Ring", "left"],
      ["fovea/7/right", "Ring", "right"],
    ]);
    expect(source.channels.some(channel => channel.topic === "left" || channel.topic === "right")).toBe(false);

    const timeline = await source.channelTimeline!();
    const relative = (ms: bigint) => Number(ms * MS - source.startNs);
    expect([...timeline.get("fovea/7/left")!.frameTimesNs!]).toEqual([relative(11n), relative(31n)]);
    expect([...timeline.get("fovea/7/right")!.frameTimesNs!]).toEqual([relative(12n)]);

    const latest = await source.latestBefore(12n * MS, ["fovea/7/left", "fovea/7/right"]);
    expect(latest.get("fovea/7/left")?.visitSample).toEqual({ at: 12n * MS, stereo: true });
    expect(latest.get("fovea/7/right")?.frameTimeNs).toBe(12n * MS);
    expect(await source.latestBefore(11n * MS, ["fovea/7/left"])).toEqual(new Map());

    expect(source.exposures!.map(e => [e.stream, e.sequence, e.status, e.stereo, e.profile])).toEqual([
      ["left", 0, "Ok", true, "lifted"],
      ["right", 0, "Ok", true, "lifted"],
      ["left", 1, "Ok", false, "lifted"],
      ["left", 2, "Late", false, "lifted"],
      ["right", 1, "Late", false, "lifted"],
      ["right", -1, "Ok", false, "lifted"],
    ]);
    expect(source.exposures![0]!.segments[0]!.startNs).toBe(9n * MS);
    await source.close();
  });

  it("starts and ends with its frames", async () => {
    const source = await openFovea(path, { groupVisits: true });
    expect([source.startNs, source.endNs]).toEqual([1n * MS, 80n * MS]);
    await source.close();
  });

  it("bounds target lifetimes by the roster", async () => {
    const source = await openFovea(path, { groupVisits: true });
    const timeline = await source.channelTimeline!();
    const relative = (ms: bigint) => Number(ms * MS - source.startNs);
    expect(timeline.get("fovea/7/left")!.intervals).toEqual([
      { startNs: relative(5n), endNs: relative(60n), disabled: false },
    ]);
    expect(timeline.get("fovea/7/right")!.intervals).toEqual([
      { startNs: relative(5n), endNs: relative(40n), disabled: false },
      { startNs: relative(40n), endNs: relative(60n), disabled: true },
    ]);
    await source.close();
  });

  it("projects footprints and the commanded path through the recorded calibration", async () => {
    const source = await openFovea(path, { groupVisits: true });
    const at12 = source.footprintsAt!(12n * MS);
    expect(at12.get("fovea/7/left")).toMatchObject({
      homography: [1, 0, 50 + PX_PER_RAD * 0.01, 0, 1, 40, 0, 0, 1],
      angle: { x: 0.01, y: 0 },
    });
    expect(at12.get("fovea/7/right")!.homography![2]).toBeCloseTo(50 + PX_PER_RAD * 0.02);
    const centre = at12.get("fovea/7/left")!.path;
    expect(centre).toHaveLength(9);
    expect(centre[0]).toEqual({ x: 100, y: 80 });
    expect(centre.at(-1)!.x).toBeCloseTo(100 + PX_PER_RAD * 0.01);
    expect(centre.every(p => p.y === 80)).toBe(true);
    expect(source.footprintsAt!(11n * MS).get("fovea/7/left")).toBeNull();
    await source.close();
  });

  it("plays footprints, never the record channels", async () => {
    const source = await openFovea(path, { groupVisits: true });
    const descriptors: string[] = [];
    const footprints: [string, number | null][] = [];
    const player = createPlayer(
      source,
      async () => bytes => Object.assign(new Uint8Array(bytes), { shape: [1, 1], channels: 1 }) as never,
      nullMeter,
      {
        publishFrame: () => {},
        emitDescriptor: topic => void descriptors.push(topic),
        emitFootprint: (channel, footprint) => void footprints.push([channel, footprint?.angle?.x ?? null]),
        emitPosition: () => {},
      },
      { now: () => 0, sleep: async () => {} },
    );
    player.play(1);
    while (player.playing) await new Promise(resolve => setTimeout(resolve, 2));
    expect(descriptors).toEqual([]);
    expect(footprints).toEqual([
      ["fovea/7/left", null], ["fovea/7/right", null],
      ["fovea/7/left", 0.01], ["fovea/7/right", 0.02],
      ["fovea/7/left", 0.01],
    ]);
    await player.close();
  });

  it("keeps footprints on raw channels of a crash-truncated recording", async () => {
    const bytes = await readFile(path);
    const truncated = `${path}.truncated.fcap`;
    await writeFile(truncated, bytes.subarray(0, bytes.length - 64));
    const source = await openFovea(truncated, { groupVisits: true });
    expect(source.truncated).toBe(true);
    expect(source.footprintsAt!(31n * MS).get("left")?.angle).toEqual({ x: 0.01, y: 0 });
    expect(source.footprintsAt!(12n * MS).get("right")?.angle).toEqual({ x: 0.02, y: 0 });
    await source.close();
  });
});
