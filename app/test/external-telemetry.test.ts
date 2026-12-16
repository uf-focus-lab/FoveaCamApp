import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TelemetryStore, TELEMETRY_RETENTION } from "../electron/telemetry-store.js";
import {
  attachInstanceTelemetry, createInstanceTelemetryClient,
  type InstanceTelemetryClient, type InstanceTelemetryUpdate,
} from "../lib/telemetry/instance.js";
import { BLINKCODE_STRIP_TOPICS, blinkCodeStripPattern } from "../lib/telemetry/blinkcode.js";
import { captureTelemetryResource, startRecordingTelemetry } from "../orchestrator/external-telemetry.js";
import { buildCaptureWorker } from "./capture-worker-build";
import { createCaptureNode } from "../orchestrator/capture-node";
import { createCaptureHelper } from "../orchestrator/capture-helper.js";
import { snapshotPreviewCapture } from "../lib/capture-preview.js";

const strip = blinkCodeStripPattern("board");
const topic = strip.topic;
const stopped = { version: 1, boardId: "board", jobId: "stop", state: "stopped", confirmation: "chain" };

function connection(store = new TelemetryStore(), instanceId = "instance-a") {
  let client: InstanceTelemetryClient;
  const main = attachInstanceTelemetry(store, instanceId, data => queueMicrotask(() => client.receive(structuredClone(data))));
  client = createInstanceTelemetryClient({
    instanceId,
    post: data => queueMicrotask(() => main.receive(structuredClone(data))),
  });
  return { store, main, client, dispose() { client.dispose(); main.dispose(); } };
}

describe("app telemetry IPC and bundles", () => {
  it("shares history across instances with trusted source and typed local ordering", async () => {
    const a = connection();
    const b = connection(a.store, "instance-b");
    try {
      expect(await b.client.exists(strip)).toBe(false);
      const p1 = await a.client.publish(topic, { payload: stopped, publishedAt: 123 });
      const p2 = await b.client.publish(topic, { payload: { ...stopped, jobId: "stop-again" } });
      await a.client.publish(topic, { payload: { state: "invalid" } });
      expect(await b.client.exists(topic)).toBe(true);
      expect(await b.client.latest(strip)).toBeNull();
      expect(await b.client.find(strip, p => p.payload.state === "stopped")).toEqual(p2);
      const history = await a.client.findAll(strip, p => p.payload.boardId === "board", { order: "oldest" });
      expect(history).toMatchObject({ entries: [p1, p2], epoch: a.store.epoch, gap: false, truncated: false });
      expect(history.entries.map(p => p.source)).toEqual([
        { transport: "app", instanceId: "instance-a" },
        { transport: "app", instanceId: "instance-b" },
      ]);
    } finally { a.dispose(); b.dispose(); }
  });

  it("snapshots the last committed observation for every retained strip on the same watermark", async () => {
    const { store, client, dispose } = connection();
    const selection = { client, topics: () => [BLINKCODE_STRIP_TOPICS] };
    try {
      const empty = await captureTelemetryResource(selection, "shot");
      expect(empty?.snapshot).toMatchObject({ selection: [], topics: [BLINKCODE_STRIP_TOPICS] });
      const active = { ...stopped, state: "active", jobId: "upload", pattern: {
        kind: "checker", leds: 16, activeLeds: 8, rows: 4, periodUs: 2000, dutyBp: 5000, invert: false,
      } };
      await client.publish(topic, { payload: active, publishedAt: 2000 });
      await client.publish(topic, { payload: stopped, publishedAt: 1000 });
      const stoppedEntry = store.latest(topic)!;
      const other = blinkCodeStripPattern("other");
      const otherActive = await client.publish(other.topic, { payload: { ...active, boardId: "other" } });
      // Invalid identity is still the latest raw observation; typed consumers must invalidate it.
      const invalid = await client.publish(other.topic, { payload: active });
      expect(await client.latest(other)).toBeNull();
      expect(await client.find(other, () => true)).toEqual(otherActive);
      const moreStrips = await Promise.all(Array.from({ length: 9 }, (_, i) => {
        const boardId = `strip-${i}`;
        return client.publish(blinkCodeStripPattern(boardId).topic, { payload: { ...stopped, boardId } });
      }));
      await client.publish("blinkcode/strip-pattern", { payload: stopped });
      const nested = await client.publish("blinkcode/strip/board/detail", { payload: 0 });
      const snapshot = client.snapshot([BLINKCODE_STRIP_TOPICS, topic]);
      const uncertain = await client.publish(topic, { payload: { ...stopped, state: "uncertain", confirmation: "unknown" } });
      const selected = await snapshot;
      expect(selected.map(seed => seed.entry)).toEqual([stoppedEntry, invalid, ...moreStrips]);
      expect(new Set(selected.map(seed => seed.through))).toEqual(new Set([nested.seq]));
      expect(selected.every(seed => seed.epoch === store.epoch)).toBe(true);
      expect((await client.snapshot([BLINKCODE_STRIP_TOPICS]))[0].entry).toEqual(uncertain);
      store.clear(topic);
      expect((await client.snapshot([BLINKCODE_STRIP_TOPICS])).some(seed => seed.topic === topic)).toBe(false);
    } finally { dispose(); }
  });

  it("finds the oldest retained match across byte-limited pages", async () => {
    const { store, client, dispose } = connection();
    try {
      const publication = { payload: "x".repeat(524140) };
      const source = { transport: "http" } as const;
      const oldest = store.publish("wide", publication, source);
      for (let i = 1; i < 60; i++) store.publish("wide", publication, source);
      expect(store.summary("wide").entries).toBe(60);
      expect(store.query("wide", { limit: 64 }).entries).toHaveLength(3);
      let visited = 0;
      const found = await client.find("wide", entry => {
        visited++;
        return entry.seq === oldest.seq;
      });
      expect(found?.seq).toBe(oldest.seq);
      expect(visited).toBe(60);
    } finally { dispose(); }
  });

  it("exposes a gap when history is cleared and the topic slot is reused between pages", async () => {
    const { store, client, dispose } = connection();
    try {
      const source = { transport: "http" } as const;
      const first = store.publish(topic, { payload: 1 }, source);
      for (let i = 2; i <= 70; i++) store.publish(topic, { payload: i }, source);
      for (let i = 0; i < TELEMETRY_RETENTION.topics - 1; i++)
        store.publish("filler/" + i, { payload: 0 }, source);
      const history = await client.findAll(topic, entry => {
        if (entry.seq !== first.seq) return false;
        store.clear(topic);
        store.publish("replacement", { payload: 0 }, source);
        store.clear("filler/0");
        store.publish(topic, { payload: "new generation" }, source);
        return true;
      }, { order: "oldest" });
      expect(history).toMatchObject({ entries: [first], gap: true, truncated: true });
    } finally { dispose(); }
  });

  it("rejects an interrupted first-match search rather than returning an ordinary miss", async () => {
    const { store, client, dispose } = connection();
    try {
      const source = { transport: "http" } as const;
      const first = store.publish(topic, { payload: 1 }, source);
      for (let i = 2; i <= 70; i++) store.publish(topic, { payload: i }, source);
      await expect(client.find(topic, entry => {
        if (entry.seq === first.seq) store.clear(topic);
        return false;
      }, { order: "oldest" })).rejects.toThrow("history changed");
    } finally { dispose(); }
  });

  it("seeds an independent watch, reports backpressure gaps, and drains through clear before disposal", async () => {
    const { store, client, dispose } = connection();
    try {
      const seed = await client.publish(topic, { payload: stopped });
      const other = await client.publish("other", { payload: 0 });
      const updates: InstanceTelemetryUpdate[] = [];
      const watch = client.watch(topic, update => updates.push(update));
      expect(await watch.ready).toEqual({
        entry: seed, droppedThrough: null, epoch: seed.epoch, topic, through: other.seq,
      });
      for (let i = 0; i < 90; i++) store.publish(topic, { payload: i }, { transport: "http" });
      const clear = store.clear(topic);
      await watch.finish();
      expect(updates[0]).toMatchObject({ kind: "entry", entry: { payload: 0 } });
      expect(updates).toContainEqual({ kind: "gap", epoch: seed.epoch, topic,
        discarded: 65, through: other.seq + 66 });
      expect(updates.at(-1)).toEqual(clear);
      const total = updates.length;
      await client.publish(topic, { payload: stopped });
      expect(updates).toHaveLength(total);
    } finally { dispose(); }
  });

  it("records seed, live entry and clear in order with both publisher and receiver clocks", async () => {
    const { store, client, dispose } = connection();
    try {
      const seed = await client.publish(topic, { payload: stopped, publishedAt: 1000 });
      const written: object[] = [];
      const finish = startRecordingTelemetry(client, [topic], doc => written.push(doc));
      const live = await client.publish(topic, { payload: { state: "uncertain" }, publishedAt: 2000 });
      const clear = store.clear(topic);
      await finish();
      const common = { topic, version: 1, instanceId: "instance-a", observedAtSteadyNs: expect.stringMatching(/^\d+$/) };
      expect(written).toEqual([
        { ...common, kind: "seed", entry: seed, epoch: seed.epoch, through: seed.seq, droppedThrough: null },
        { ...common, kind: "entry", entry: live },
        { ...common, ...clear },
      ]);
    } finally { dispose(); }
  });

  it("records first reports from newly discovered strips using their concrete topics", async () => {
    const { store, client, dispose } = connection();
    try {
      const seed = await client.publish(topic, { payload: stopped, publishedAt: 1000 });
      const written: object[] = [];
      const finish = startRecordingTelemetry(client, [BLINKCODE_STRIP_TOPICS], doc => written.push(doc));
      const other = blinkCodeStripPattern("arrived-later").topic;
      await client.publish("blinkcode/strip/board/detail", { payload: 0 });
      const live = await client.publish(other, { payload: { ...stopped, boardId: "arrived-later" }, publishedAt: 2000 });
      const clear = store.clear(topic);
      await finish();
      expect(written).toMatchObject([
        { topic, kind: "seed", entry: seed, epoch: seed.epoch, through: seed.seq, droppedThrough: null },
        { topic: other, kind: "entry", entry: live },
        { topic, ...clear },
      ]);
    } finally { dispose(); }
  });

  it("writes a single unavailable record for a failed watch seed", async () => {
    const { client, dispose } = connection();
    try {
      const written: object[] = [];
      const failed = "invalid//topic";
      const finish = startRecordingTelemetry(client, [failed, topic], doc => written.push(doc));
      await finish();
      expect(written).toEqual([
        expect.objectContaining({ kind: "unavailable", topic: failed, error: expect.any(String) }),
        expect.objectContaining({ kind: "seed", topic, entry: null }),
      ]);
    } finally { dispose(); }
  });

  it("invalidates a typed watch when the publisher replaces a valid report with an unknown version", async () => {
    const { client, dispose } = connection();
    try {
      const seed = await client.publish(topic, { payload: stopped });
      const updates: InstanceTelemetryUpdate[] = [];
      const watch = client.watch(strip, update => updates.push(update));
      expect((await watch.ready).entry).toEqual(seed);
      const next = await client.publish(topic, { payload: { ...stopped, version: 2 } });
      await watch.finish();
      expect(updates).toEqual([{ kind: "unrecognized", epoch: next.epoch, topic, seq: next.seq }]);
    } finally { dispose(); }
  });

  it("persists the preview-request selection even when the report and selector change before save", async () => {
    const { store, client, dispose } = connection();
    const dir = await mkdtemp(join(tmpdir(), "external-telemetry-capture-"));
    let selected = true;
    const workerFile = await buildCaptureWorker();
    const helper = createCaptureHelper({
      createNode: options => createCaptureNode({ ...options, workerFile }),
      id: "capture/telemetry-test", broker: {} as never, rawPipes: {} as never,
      graphInputs: { single: "preview-only" }, camera: () => null, snapshot: () => null,
      recordingActive: () => false, telemetry: () => {},
      externalTelemetry: { client, topics: () => selected ? [BLINKCODE_STRIP_TOPICS] : [] },
    });
    try {
      const seed = await client.publish(topic, { payload: stopped, publishedAt: 123 });
      const frame = { data: Uint8Array.of(1, 2, 3, 255).buffer, shape: [1, 1], channels: 4 };
      const preview = snapshotPreviewCapture({ left: frame, center: frame, right: frame });
      helper.build();
      const staged = helper.stagePreviewCapture(preview);
      await client.publish(topic, { payload: { state: "uncertain" } });
      await staged;
      selected = false;
      await helper.save(dir, "png");
      const snapshot = JSON.parse(await readFile(join(dir, "external-telemetry.json"), "utf8"));
      expect(snapshot).toMatchObject({ instanceId: "instance-a", mode: "preview",
        selection: [{ topic, through: seed.seq, entry: seed, epoch: store.epoch }] });
      expect((await readFile(join(dir, "left.png")))[24]).toBe(8);
      const quick = await helper.quickCapture(join(dir, "disabled"), preview);
      await expect(readFile(join(quick, "external-telemetry.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await helper.stop();
      await rm(dir, { recursive: true, force: true });
      dispose();
    }
  });
});
