// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import assert from "node:assert/strict";
import { open } from "node:fs/promises";
import { McapIndexedReader } from "@mcap/core";
import { Aravis, Pipe } from "core";
import type { Camera } from "core/Aravis";
import { openFovea } from "@src/viewer/source";
import { asBroker, leasePipe } from "@orchestrator/pipe-session";
import { createRawPipeRegistry } from "@orchestrator/raw-pipe";
import { createMultiFoveaRecording } from "@modules/multi-fovea/recording";
import { mcapReadable, visitAttachments } from "@modules/multi-fovea/visit-attachment";
import type { VisitJournal } from "@modules/multi-fovea/planner/journal";
import type { PlannedVisit } from "@modules/multi-fovea/planner/loop";
import type { VisitEvent } from "@orchestrator/visit-controller";

type SavedClock = { offsetNs: string; toleranceUs: number; maxSkewUs: number };
type Recorded = { stream: string; frameSeq: number; tNs: string; logTimeNs: string };
type Join = {
  kind: "association" | "stereo"; targetId: string; revision: number; eye?: "L" | "R";
  frameSeq?: number | null; logTimeNs?: string; residualUs?: number; reason?: string | null;
  paired?: boolean; skewUs?: number;
};

export function createRigRecording(cams: Record<"L" | "C" | "R", Camera>, journal: VisitJournal) {
  const broker = asBroker(Pipe);
  const rawPipes = createRawPipeRegistry({
    advertise: spec => broker.advertise(spec),
    attach: (kind, camera, id) => void Aravis.attachBrick(kind, id, { camera }),
    detach: (_, id) => void Aravis.detachBrick(id),
    unadvertise: id => broker.drop(id),
  });
  const wrap = (camera: Camera) => ({ source: camera, camera });
  return createMultiFoveaRecording({
    cameras: () => ({ L: wrap(cams.L), C: wrap(cams.C), R: wrap(cams.R) }),
    wideCamera: () => null,
    rawPipes,
    journal,
    connect: id => {
      const lease = leasePipe(broker, id);
      return { shmName: lease.handle.shmName, spec: lease.handle.spec, release: lease.release };
    },
    compressStreams: () => ({ left: false, center: false, right: false }),
    readMethod: async () => "none",
    finished: () => {},
    telemetry: () => {},
  });
}

export async function verifyRollingRecording(base: string, { partial = false } = {}) {
  const file = await open(base + ".fcap", "r");
  try {
    const reader = await McapIndexedReader.Initialize({ readable: mcapReadable(file) });
    const events = [];
    for await (const data of visitAttachments(reader))
      events.push(...Buffer.from(data).toString().trim().split("\n").map(line => JSON.parse(line)));
    const [header] = events;
    const footer = events.at(-1);
    assert.equal(header.source, "rolling");
    assert.equal(footer.kind, "end");
    assert.equal(footer.status, "complete");
    assert.equal(footer.droppedEvents, 0);
    assert.equal(events.filter(e => e.kind === "cutoff").length, 1);
    assert(!events.some(e => ["fault", "interrupted", "release-error"].includes(e.kind)));
    const metadata = new Map<string, Map<string, string>>();
    for await (const m of reader.readMetadata()) metadata.set(m.name, m.metadata);
    assert.deepEqual(JSON.parse(metadata.get("fovea:session")!.get("visitJournal")!), {
      schema: "fovea.visits/v1", recordingId: header.recordingId, runId: header.runId,
    });
    const frames = { left: 0, center: 0, right: 0 };
    const saved: Recorded[] = events.filter(e => e.kind === "recorded");
    const noticeIds = saved.map(e => [e.stream, e.frameSeq, e.logTimeNs].join("/"));
    const ids = new Set(noticeIds);
    assert.equal(ids.size, saved.length, "duplicate native identities");
    for await (const msg of reader.readMessages()) {
      const topic = reader.channelsById.get(msg.channelId)!.topic;
      if (topic !== "left" && topic !== "right" && topic !== "center") continue;
      frames[topic]++;
      assert(msg.data.length > 0);
      assert(ids.delete([topic, msg.sequence, msg.logTime].join("/")), "unknown native message");
    }
    assert.equal(ids.size, 0, "missing native messages");
    const viewer = await openFovea(base + ".fcap");
    try {
      assert(!viewer.truncated, "Viewer could not open the indexed container");
      const readback = new Set(saved.map(e => [e.stream, e.logTimeNs].join("/")));
      for await (const msg of viewer.messages({ topics: Object.keys(frames) })) {
        const topic = viewer.channels.find(c => c.id === msg.channelId)!.topic;
        assert(readback.delete([topic, msg.logTime].join("/")), "unexpected Viewer frame");
      }
      assert.equal(readback.size, 0, "Viewer missed recorded frames");
    } finally {
      await viewer.close();
    }
    for (const [stream, count] of Object.entries(frames)) {
      assert(count > 0, `empty ${stream} stream`);
      assert.equal(footer.details.missing[stream], 0);
      assert.equal(footer.details.streams[stream].dropped, 0, `dropped ${stream} frames`);
      assert.equal(footer.details.streams[stream].frames, count);
    }

    const plans: PlannedVisit[] = [...header.recentPlans, ...events.filter(e => e.kind === "planned")];
    const checkpoint: VisitEvent[] = header.recentEvents.filter((e: VisitEvent) => e.kind === "marker");
    const observed: VisitEvent[] = events.filter(e => e.kind === "marker");
    const markers = [...checkpoint, ...observed];
    const clocks = new Map<VisitEvent, SavedClock>();
    let current = header.rollingClock;
    for (const row of header.recentEvents) {
      if (row.kind === "marker") clocks.set(row, row.rollingClock ?? current);
    }
    for (const row of events) {
      if (row.kind === "rolling-clock") current = row.clock;
      if (row.kind === "marker") clocks.set(row, current);
    }
    if (!partial) {
      assert.equal(markers.length, plans.reduce((n, p) => n + p.schedule.markers.length, 0));
      assert(events.some(e => e.kind === "released" && e.state.closed));
    }
    const used = new Set<string>();
    let stereo = 0, maxSkewUs = 0, maxResidualUs = 0;
    for (const e of markers) {
      const clock = clocks.get(e);
      assert(clock, "missing rolling clock");
      const plan = plans.find(p => p.visit === e.visit)!;
      const { cameras } = plan.schedule.markers[e.marker!];
      assert.equal(e.status, 0);
      assert(e.triggerUs > 0 && e.triggerEndUs > e.triggerUs);
      assert.deepEqual(Object.keys(e.edges).sort(), [...cameras].sort());
      const end = BigInt(clock.offsetNs) + BigInt(e.triggerEndUs) * 1000n;
      const related: Join[] = events.filter(row => row.run === e.run && row.visit === e.visit &&
        row.marker === e.marker && (row.kind === "association" || row.kind === "stereo"));
      let paired = true;
      for (const eye of cameras) {
        const edge = e.edges[eye]!;
        assert(edge.riseUs >= e.triggerUs && edge.fallUs > edge.riseUs);
        const stream = eye === "L" ? "left" : "right";
        const rows = related.filter(row => row.kind === "association" && row.eye === eye);
        assert.equal(rows.length, 1, "missing or duplicate join");
        const [row] = rows;
        const candidates: Recorded[] = saved.filter(frame => frame.stream === stream && frame.tNs !== frame.logTimeNs &&
          Math.abs(Number(BigInt(frame.tNs) - end)) <= clock.toleranceUs * 1000);
        if (!candidates.length && partial && (checkpoint.includes(e) || e === observed.at(-1))) {
          assert.equal(row.frameSeq, null);
          paired = false;
          continue;
        }
        assert.equal(candidates.length, 1, `visit ${e.visit} ${eye} at ${end}, nearest residuals (us) ${saved.filter(f => f.stream === stream)
          .map(f => Number(BigInt(f.tNs) - end) / 1000).sort((a,b) => Math.abs(a) - Math.abs(b)).slice(0,3)}`);
        const [frame] = candidates;
        const identity = [stream, frame.frameSeq, frame.logTimeNs].join("/");
        assert(!used.has(identity), "native frame was reused");
        used.add(identity);
        const residualUs = Number(BigInt(frame.tNs) - end) / 1000;
        maxResidualUs = Math.max(maxResidualUs, Math.abs(residualUs));
        assert.equal(row.targetId, plan.target.id);
        assert.equal(row.revision, plan.target.revision);
        assert.equal(row.frameSeq, frame.frameSeq);
        assert.equal(row.logTimeNs, frame.logTimeNs);
        assert.equal(row.residualUs, residualUs);
        assert.equal(row.reason, null);
      }
      if (cameras.length === 2 && paired) {
        stereo++;
        const { L, R } = e.edges;
        const skewUs = Math.max(Math.abs(L!.riseUs - R!.riseUs), Math.abs(L!.fallUs - R!.fallUs));
        maxSkewUs = Math.max(maxSkewUs, skewUs);
        assert(skewUs <= clock.maxSkewUs);
        assert(related.some(row => row.kind === "stereo" && row.paired && row.skewUs === skewUs));
      }
    }
    const unmatched = frames.left + frames.right - used.size;
    assert(stereo > 0, "no complete stereo pair");
    assert(unmatched <= (partial ? 2 : 0), `${unmatched} unassigned fovea frames`);
    return { frames, markers: observed.length, matched: used.size, stereo, maxSkewUs, maxResidualUs, unmatched };
  } finally {
    await file.close();
  }
}
