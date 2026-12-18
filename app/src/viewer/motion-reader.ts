// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Format-4 recordings: target tracks, lifetimes and footprints from the
// exposure records, the target roster and the recorded calibrations.
// spec: docs/spec/application/viewer.md#format-4-recordings

import {
  CALIBRATION_TOPIC,
  EXPOSURE_TOPIC,
  TARGETS_TOPIC,
  type RecordedCalibration,
  type RecordedRoster,
} from "../../../docs/schema/fovea.js";
import { centrePath, homographyAt } from "./recorded-calibration.js";
import type {
  CommandSegment, FoveaChannel, FrameExposure, FrameFootprint, MotionExposureRecord, MotionRecord,
  RecordingContainer, TargetTrack, TrackInterval,
} from "./motion-record.js";

const byTime = (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;

/** A frame joins its target's track when its exposure succeeded. Both eyes of
 *  a successful stereo exposure become available at the later eye's log time. */
export function fromMotionRecords(
  records: readonly MotionExposureRecord[],
  rawChannels: readonly FoveaChannel[],
  labels: ReadonlyMap<string, string> = new Map(),
): Omit<MotionRecord, "footprints"> {
  const ok = (record: MotionExposureRecord) =>
    record.status === "Ok" && record.targetId !== null && record.sequence >= 0;
  const eyes = Map.groupBy(records.filter(ok), record => record.exposureId);
  const pairOf = (record: MotionExposureRecord) => {
    const group = eyes.get(record.exposureId) ?? [];
    return group.length === 2 && group[0]!.stream !== group[1]!.stream &&
      group[0]!.targetId === group[1]!.targetId ? group : null;
  };

  const exposures: FrameExposure[] = records.map(record => {
    const { exposureId: _, ...exposure } = record;
    return { ...exposure, stereo: ok(record) && !!pairOf(record) };
  });
  exposures.sort((a, b) => byTime(a.logTime, b.logTime) || a.stream.localeCompare(b.stream));

  const rawByTopic = new Map(rawChannels.map(channel => [channel.topic, channel]));
  const output = new Map<string, TargetTrack>();
  const placed = records.filter(ok).flatMap(record => {
    const raw = rawByTopic.get(record.stream);
    if (!raw) return [];
    const pair = pairOf(record);
    const availableAt = pair
      ? pair.reduce((max, eye) => eye.logTime > max ? eye.logTime : max, 0n)
      : record.logTime;
    return [{ record, raw, topic: `fovea/${encodeURIComponent(record.targetId!)}/${record.stream}`, availableAt, stereo: !!pair }];
  });
  let nextId = Math.max(0, ...rawChannels.map(channel => channel.id)) + 1;
  for (const topic of [...new Set(placed.map(entry => entry.topic))].sort()) {
    const { record, raw } = placed.find(entry => entry.topic === topic)!;
    output.set(topic, {
      raw, frames: [],
      channel: { ...raw, id: nextId++, topic, metadata: {
        ...raw.metadata, targetId: record.targetId!,
        targetLabel: labels.get(record.targetId!) ?? record.targetId!, eye: record.stream,
      } },
    });
  }
  for (const { record, topic, availableAt, stereo } of placed)
    output.get(topic)!.frames.push({ logTime: record.logTime, sequence: record.sequence, availableAt, stereo });
  const tracks = [...output.values()];
  for (const track of tracks) track.frames.sort((a, b) => byTime(a.availableAt, b.availableAt));
  return { tracks, exposures };
}

type Json = Record<string, unknown>;

const bigintOrNull = (value: unknown) =>
  typeof value === "string" && /^-?\d+$/.test(value) ? BigInt(value) : null;

function segmentOf(value: Json): CommandSegment {
  return { ...(value as unknown as CommandSegment), startNs: bigintOrNull(value.startNs) ?? 0n };
}

/** One `motion/exposures` message; null when it is not an exposure record. */
export function parseExposureRecord(data: Uint8Array): MotionExposureRecord | null {
  const value = JSON.parse(new TextDecoder().decode(data)) as Json;
  const logTime = bigintOrNull(value.logTime);
  if (logTime === null || (value.stream !== "left" && value.stream !== "right") ||
      typeof value.exposureId !== "number" || typeof value.sequence !== "number") return null;
  const strobe = (value.strobe ?? {}) as Json;
  return {
    ...(value as unknown as MotionExposureRecord),
    logTime,
    triggerNs: bigintOrNull(value.triggerNs),
    releaseNs: bigintOrNull(value.releaseNs),
    strobe: { riseNs: bigintOrNull(strobe.riseNs), fallNs: bigintOrNull(strobe.fallNs) },
    segments: Array.isArray(value.segments) ? (value.segments as Json[]).map(segmentOf) : [],
    trackUpdates: Array.isArray(value.trackUpdates) ? value.trackUpdates as number[] : [],
  };
}

async function readJson<T>(container: RecordingContainer, topic: string): Promise<{ logTime: bigint; value: T }[]> {
  if (!container.channels.some(channel => channel.topic === topic)) return [];
  const out: { logTime: bigint; value: T }[] = [];
  for await (const { logTime, data } of container.readMessages(topic))
    out.push({ logTime, value: JSON.parse(new TextDecoder().decode(data)) as T });
  return out;
}

type Roster = { at: bigint; targets: Map<string, RecordedRoster["targets"][number]> };

/** A target's lifetime on one eye: present intervals, paused ones marked
 *  disabled. Undefined when the recording carries no roster for it. */
export function rosterIntervals(
  rosters: readonly Roster[],
  targetId: string,
  eye: string,
  start: bigint,
  end: bigint,
): TrackInterval[] | undefined {
  const out: TrackInterval[] = [];
  let state: boolean | undefined;
  let since = start;
  for (const { at, targets } of rosters) {
    if (at > end) break;
    const time = at < start ? start : at;
    const target = targets.get(targetId);
    const disabled = target === undefined ? undefined : target.enabled === false ||
      (target.eyes === "L" && eye === "right") || (target.eyes === "R" && eye === "left");
    if (disabled === state) continue;
    if (state !== undefined && time > since) out.push({ startNs: since, endNs: time, disabled: state });
    state = disabled;
    since = time;
  }
  if (state !== undefined) out.push({ startNs: since, endNs: end + 1n, disabled: state });
  return out.length ? out : undefined;
}

function footprintsOf(
  records: readonly MotionExposureRecord[],
  calibrations: ReadonlyMap<string, RecordedCalibration>,
  rawChannels: readonly FoveaChannel[],
): FrameFootprint[] {
  const rawByTopic = new Map(rawChannels.map(channel => [channel.topic, channel]));
  return records.flatMap(record => {
    const eye = calibrations.get(record.calibrationId)?.[record.stream];
    const raw = rawByTopic.get(record.stream);
    if (!eye || !raw || record.sequence < 0) return [];
    const angle = record.intended?.angles ?? null;
    return [{
      stream: record.stream,
      logTime: record.logTime,
      sequence: record.sequence,
      homography: angle && homographyAt(eye, angle),
      angle,
      path: centrePath(eye, record.segments, Number(raw.metadata.width), Number(raw.metadata.height)),
    }];
  }).sort((a, b) => byTime(a.logTime, b.logTime));
}

export async function readMotionRecording(container: RecordingContainer): Promise<MotionRecord> {
  const records: MotionExposureRecord[] = [];
  if (container.channels.some(channel => channel.topic === EXPOSURE_TOPIC))
    for await (const { data } of container.readMessages(EXPOSURE_TOPIC)) {
      const record = parseExposureRecord(data);
      if (record) records.push(record);
    }
  const calibrations = new Map((await readJson<RecordedCalibration>(container, CALIBRATION_TOPIC))
    .map(({ value }) => [value.id, value]));
  const rosters: Roster[] = (await readJson<RecordedRoster>(container, TARGETS_TOPIC))
    .filter(({ value }) => Array.isArray(value?.targets))
    .map(({ logTime, value }) => ({ at: logTime, targets: new Map(value.targets.map(target => [target.id, target])) }))
    .sort((a, b) => byTime(a.at, b.at));
  const labels = new Map<string, string>();
  for (const { targets } of rosters)
    for (const target of targets.values()) if (target.label) labels.set(target.id, target.label);

  const { tracks, exposures } = fromMotionRecords(records, container.channels, labels);
  if (rosters.length)
    for (const track of tracks) {
      const { targetId, eye } = track.channel.metadata;
      track.intervals = rosterIntervals(rosters, targetId!, eye!, container.startNs, container.endNs);
    }
  return { tracks, exposures, footprints: footprintsOf(records, calibrations, container.channels) };
}
