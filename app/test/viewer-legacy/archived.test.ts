// Archived pre-4.0.0 multi-fovea recordings, reduced to the metadata the
// legacy reader consults (no frame data). Expected outputs were taken from the
// original recordings.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { openFovea } from "@src/viewer/source";
import { readLegacyRecording } from "@src/viewer/legacy/index";
import { RECORDING_FORMAT_KEY, RECORDING_FORMAT_VERSION, type FoveaChannel, type TargetTrack } from "@src/viewer/motion-record";
import { ndjson, removeContainers, writeContainer, type ContainerSpec } from "./container";

type Fixture = Omit<ContainerSpec, "channels" | "session"> & {
  session: Record<string, string>;
  startNs: string;
  endNs: string;
  channels: (ContainerSpec["channels"][number] & { id: number })[];
};

const FIXTURES = join(__dirname, "fixtures");
const NAMES = ["multi-fovea-online", "multi-fovea-split-journal", "multi-fovea-roster"];
afterAll(removeContainers);

async function load(name: string) {
  const fixture = JSON.parse(gunzipSync(await readFile(join(FIXTURES, `${name}.json.gz`))).toString()) as Fixture;
  const expected = JSON.parse(await readFile(join(FIXTURES, `${name}.expected.json`), "utf8"));
  return { fixture, expected };
}

function rawChannels(fixture: Fixture): FoveaChannel[] {
  return fixture.channels.map(channel => ({
    ...channel, metadata: { ...channel.metadata, messageEncoding: channel.messageEncoding },
  }));
}

function summarize(tracks: readonly TargetTrack[]) {
  return tracks.map(track => ({
    topic: track.channel.topic, id: track.channel.id, raw: track.raw.topic,
    targetId: track.channel.metadata.targetId, targetLabel: track.channel.metadata.targetLabel,
    eye: track.channel.metadata.eye,
    frames: track.frames.map(frame => [String(frame.logTime), frame.sequence, String(frame.availableAt), frame.stereo]),
    intervals: track.intervals?.map(span => [String(span.startNs), String(span.endNs), span.disabled ?? null]) ?? null,
  }));
}

describe.each(NAMES)("%s", name => {
  it("rebuilds the target tracks recorded by the original file", async () => {
    const { fixture, expected } = await load(name);
    const record = await readLegacyRecording({
      session: fixture.session,
      channels: rawChannels(fixture),
      startNs: BigInt(fixture.startNs),
      endNs: BigInt(fixture.endNs),
      attachmentNames: Object.keys(fixture.attachments),
      readAttachment: async attachment => [ndjson(fixture.attachments[attachment]!)],
      readMessages: async function* () {},
    });
    expect(summarize(record.tracks)).toEqual(expected.tracks);

    const placed = record.tracks.flatMap(track => track.frames.map(frame =>
      [track.channel.metadata.eye, String(frame.logTime), frame.sequence, track.channel.metadata.targetId, frame.stereo].join()));
    const exposed = record.exposures.map(exposure =>
      [exposure.stream, String(exposure.logTime), exposure.sequence, exposure.targetId, exposure.stereo].join());
    expect(exposed.toSorted()).toEqual(placed.toSorted());
    expect(record.exposures.every(exposure => exposure.status === "Ok" && exposure.releaseNs !== null)).toBe(true);
  });

  it("opens in the viewer with the original grouped channels and timeline", async () => {
    const { fixture, expected } = await load(name);
    const source = await openFovea(await writeContainer(fixture), { groupVisits: true });
    try {
      const timeline = await source.channelTimeline!();
      const counts = await source.messageCounts();
      const fovea = source.channels.filter(channel => channel.topic.startsWith("fovea/")).map(channel => channel.topic);
      expect({
        channels: source.channels.map(channel => ({
          topic: channel.topic, targetLabel: channel.metadata.targetLabel ?? null, eye: channel.metadata.eye ?? null,
        })),
        startNs: String(source.startNs),
        endNs: String(source.endNs),
        timeline: Object.fromEntries(fovea.map(topic => [topic, {
          frameTimesNs: [...timeline.get(topic)!.frameTimesNs!],
          intervals: timeline.get(topic)!.intervals ?? null,
        }])),
        counts: Object.fromEntries(fovea.map(topic => [topic, counts.get(topic)])),
      }).toEqual(expected.viewer);
      expect(source.exposures).toHaveLength(fovea.reduce((sum, topic) => sum + counts.get(topic)!, 0));
    } finally {
      await source.close();
    }
  });
});

it("leaves a versioned recording to its own reader", async () => {
  const { fixture } = await load(NAMES[0]!);
  const source = await openFovea(await writeContainer({
    ...fixture, session: { ...fixture.session, [RECORDING_FORMAT_KEY]: RECORDING_FORMAT_VERSION },
  }), { groupVisits: true });
  try {
    expect(source.channels.map(channel => channel.topic)).toEqual(fixture.channels.map(channel => channel.topic));
    expect(source.exposures).toEqual([]);
  } finally {
    await source.close();
  }
});

it("shows raw channels for a legacy recording without a visit journal", async () => {
  const { fixture } = await load(NAMES[0]!);
  const { visitJournal: _, ...session } = fixture.session;
  const source = await openFovea(await writeContainer({ ...fixture, attachments: {}, session }), { groupVisits: true });
  try {
    expect(source.channels.map(channel => channel.topic)).toEqual(fixture.channels.map(channel => channel.topic));
    expect(source.exposures).toEqual([]);
  } finally {
    await source.close();
  }
});
