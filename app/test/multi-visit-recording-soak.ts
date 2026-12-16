// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McapIndexedReader } from "@mcap/core";
import { Pipe } from "core";
import { expect, it } from "vitest";
import { openFovea } from "@src/viewer/source";
import { asBroker } from "@orchestrator/pipe-session";
import { createRawPipeRegistry } from "@orchestrator/raw-pipe";
import { createMultiFoveaRecording } from "@modules/multi-fovea/recording";
import { visitAttachments } from "@modules/multi-fovea/visit-attachment";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { demoRig, demoTargets, runSimulation } from "@modules/multi-fovea/planner/simulation";

it("matches actual native write identities through final drain without touching any camera", async () => {
  const dir = await mkdtemp(join(tmpdir(), "visit-mcap-"));
  const base = join(dir, "proof");
  const broker = asBroker(Pipe);
  const rawPipes = createRawPipeRegistry({
    advertise: spec => broker.advertise(spec),
    attach: (_, __, id) => Pipe.attachSynthetic(id, 120, 7),
    detach: (_, id) => Pipe.close(id),
    unadvertise: id => Pipe.drop(id),
  });
  const camera = (serial: string) => ({
    source: { serial, pixel_format: "Mono8", getFeatureInt: (k: string) => k === "Width" ? 32 : 16 },
    camera: null,
  });
  const journal = new VisitJournal({ source: "simulation" });
  const targets = demoTargets();
  const [object, ring, strip] = runSimulation(demoRig(), targets, 1);
  journal.roster(targets);
  journal.turn(object);
  journal.turn(ring);
  const recording = createMultiFoveaRecording({
    cameras: () => ({ L: camera("visit-L"), C: camera("visit-C"), R: camera("visit-R") }),
    wideCamera: () => null,
    rawPipes,
    journal,
    connect: id => {
      const h = broker.connect(id);
      return { shmName: h.shmName, spec: h.spec, release: () => void broker.disconnect(id) };
    },
    compressStreams: () => ({ left: false, center: false, right: false }),
    readMethod: async () => "none",
    finished: () => {},
    telemetry: () => {},
  });
  try {
    expect(await recording.start(base)).toBe(true);
    journal.turn(strip);
    await new Promise(resolve => setTimeout(resolve, 380));
    await recording.stop();

    const file = await readFile(base + ".fcap");
    const reader = await McapIndexedReader.Initialize({ readable: {
      size: async () => BigInt(file.length),
      read: async (off, length) => file.subarray(Number(off), Number(off + length)),
    } });
    const expected: string[] = [];
    for await (const m of reader.readMessages()) {
      const topic = reader.channelsById.get(m.channelId)!.topic;
      if (["left", "right", "center"].includes(topic))
        expected.push([topic, m.sequence, m.logTime].join("/"));
    }
    expect(await readdir(dir)).toEqual(["proof.fcap"]);
    let jsonl = "";
    for await (const data of visitAttachments(reader)) jsonl += Buffer.from(data).toString();
    const events = jsonl.trim().split("\n").map(s => JSON.parse(s));
    const metadata = new Map<string, Map<string, string>>();
    for await (const m of reader.readMetadata()) metadata.set(m.name, m.metadata);
    expect(JSON.parse(metadata.get("fovea:session")!.get("visitJournal")!)).toEqual({
      schema: "fovea.visits/v1", recordingId: events[0].recordingId, runId: journal.runId,
    });
    expect(events[0].recentPlans.map((p: typeof object) => p.visit)).toEqual([1, 2]);
    expect(events[1]).toMatchObject({ kind: "planned", visit: 3 });
    const actual = events.filter(e => e.kind === "recorded")
      .map(e => [e.stream, e.frameSeq, e.logTimeNs].join("/"));
    expect(expected.length).toBeGreaterThan(0);
    expect(actual.sort()).toEqual(expected.sort());
    const viewer = await openFovea(base + ".fcap");
    try {
      expect(viewer.truncated).toBe(false);
      let count = 0;
      for await (const _ of viewer.messages({ topics: ["left", "center", "right"] })) count++;
      expect(count).toBe(expected.length);
    } finally {
      await viewer.close();
    }
    expect(events.at(-1)).toMatchObject({
      kind: "end", status: "complete", details: { missing: { left: 0, right: 0, center: 0 } },
    });
    console.log(`Verified ${actual.length} native write identities in ${file.length} bytes`);
  } finally {
    if (recording.active) await recording.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
