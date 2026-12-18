// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Target tracks from format-4 exposure records.

import type {
  FoveaChannel, FrameExposure, MotionExposureRecord, MotionRecord, TargetTrack,
} from "./motion-record.js";

const byTime = (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;

/** A frame joins its target's track when its exposure succeeded. Both eyes of
 *  a successful stereo exposure become available at the later eye's log time. */
export function fromMotionRecords(
  records: readonly MotionExposureRecord[],
  rawChannels: readonly FoveaChannel[],
  labels: ReadonlyMap<string, string> = new Map(),
): MotionRecord {
  const ok = (record: MotionExposureRecord) => record.status === "Ok" && record.targetId !== null;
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
