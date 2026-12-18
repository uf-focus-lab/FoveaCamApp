import { afterAll, expect, it } from "vitest";
import { openFovea } from "@src/viewer/source";
import { removeContainers, writeContainer, type ContainerSpec } from "./container";

afterAll(removeContainers);

const raw = (topic: string) => ({ topic, messageEncoding: "x-fovea-raw", metadata: { dtype: "U16", pixelFormat: "Mono16" } });

/** Frames at `seconds`, numbered per stream in write order. */
function frames(writes: [stream: string, seconds: number][]): ContainerSpec["frames"] {
  const next = new Map<string, number>();
  return writes.map(([stream, seconds]) => {
    const sequence = next.get(stream) ?? 0;
    next.set(stream, sequence + 1);
    return [stream, sequence, String(BigInt(Math.round(seconds * 1e9)))];
  });
}

const container = (writes: [string, number][], journal: unknown[]) => writeContainer({
  channels: [...new Set(writes.map(([stream]) => stream))].map(raw),
  frames: frames(writes),
  attachments: { "visits.jsonl": journal },
  chunkSize: 1,
});

it("keeps raw access and seeks grouped stereo atomically across the two raw log times", async () => {
  const path = await container([
    ["center", 0], ["left", 0.1], ["right", 0.11], ["left", 0.2], ["right", 0.21],
  ], [
    { kind: "checkpoint", schema: "fovea.visits/v1", targets: [{ id: "A", label: "Object" }] },
    ...[0, 1].flatMap(frameSeq => {
      const id = { run: 1, visit: frameSeq, marker: 0, targetId: "A", revision: 1 };
      return [
        ...["left", "right"].flatMap((stream, eyeIndex) => {
          const logTimeNs = String((frameSeq + 1) * 100_000_000 + eyeIndex * 10_000_000);
          return [
            { kind: "recorded", frameSeq, stream, logTimeNs },
            { kind: "association", ...id, eye: eyeIndex === 0 ? "L" : "R", frameSeq, stream, logTimeNs },
          ];
        }),
        { kind: "stereo", ...id, paired: true },
      ];
    }),
  ]);
  const plain = await openFovea(path);
  try {
    expect(plain.channels.map(channel => channel.topic)).toEqual(["center", "left", "right"]);
  } finally { await plain.close(); }
  const grouped = await openFovea(path, { groupVisits: true });
  try {
    const topics = ["fovea/A/left", "fovea/A/right"];
    expect(grouped.channels.map(channel => channel.topic)).toEqual(["center", ...topics]);
    const timeline = await grouped.channelTimeline!();
    expect([...timeline.get("center")!.frameTimesNs!]).toEqual([0]);
    expect([...timeline.get(topics[0]!)!.frameTimesNs!]).toEqual([100_000_000, 200_000_000]);
    expect([...timeline.get(topics[1]!)!.frameTimesNs!]).toEqual([110_000_000, 210_000_000]);

    const betweenEyes = 205_000_000n;
    const previous = await grouped.latestBefore(betweenEyes, topics);
    expect([...previous.values()].map(frame => frame.logTime)).toEqual([110_000_000n, 110_000_000n]);
    const played = [];
    for await (const message of grouped.messages({ startNs: betweenEyes, topics })) played.push(message);
    expect(played.map(frame => frame.logTime)).toEqual([210_000_000n, 210_000_000n]);
    expect(new Set(played.map(frame => frame.channelId)).size).toBe(2);
  } finally { await grouped.close(); }
});

it("uses roster lifetimes for each eye and suppresses stale frames across a target gap", async () => {
  const A = { id: "A", label: "Object", eyes: "stereo", enabled: true };
  const evidence = (frameSeq: number, stream: string, logTimeNs: string, visit: number) => [
    { kind: "recorded", frameSeq, stream, logTimeNs },
    { kind: "association", run: 1, visit, marker: 0, targetId: "A", revision: visit,
      eye: stream === "left" ? "L" : "R", frameSeq, stream, logTimeNs },
  ];
  const path = await container([
    ["center", 0], ["left", 0.1], ["right", 0.11], ["left", 0.7], ["center", 1],
  ], [
    { kind: "checkpoint", schema: "fovea.visits/v1", targets: [A], logTimeNs: "0" },
    ...evidence(0, "left", "100000000", 1),
    ...evidence(0, "right", "110000000", 2),
    { kind: "roster", targets: [{ ...A, enabled: false }], logTimeNs: "200000000" },
    { kind: "roster", targets: [], removed: ["A"], logTimeNs: "300000000" },
    { kind: "roster", targets: [{ ...A, eyes: "L" }], logTimeNs: "600000000" },
    ...evidence(1, "left", "700000000", 3),
    { kind: "roster", targets: [], removed: ["A"], logTimeNs: "1000000000" },
  ]);
  const grouped = await openFovea(path, { groupVisits: true });
  try {
    const left = "fovea/A/left";
    const right = "fovea/A/right";
    const timeline = await grouped.channelTimeline!();
    expect(timeline.get(left)!.intervals).toEqual([
      { startNs: 0, endNs: 200_000_000, disabled: false },
      { startNs: 200_000_000, endNs: 300_000_000, disabled: true },
      { startNs: 600_000_000, endNs: 1_000_000_000, disabled: false, endExclusive: true },
    ]);
    expect(timeline.get(right)!.intervals?.at(-1)).toEqual(
      { startNs: 600_000_000, endNs: 1_000_000_000, disabled: true, endExclusive: true },
    );
    for (const time of [200_000_000n, 400_000_000n, 650_000_000n]) {
      expect((await grouped.latestBefore(time, [left, right])).size).toBe(0);
    }
    expect([...(await grouped.latestBefore(999_999_999n, [left, right])).keys()]).toEqual([left]);
    expect((await grouped.latestBefore(1_000_000_000n, [left, right])).size).toBe(0);
  } finally { await grouped.close(); }
});
