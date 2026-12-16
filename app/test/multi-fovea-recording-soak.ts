// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { describe, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Aravis, Pipe } from "core";
import { asBroker } from "@orchestrator/pipe-session";
import {
  createRawPipeRegistry,
  type RawPipeSeam,
} from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import { createMultiFoveaRecording } from "../modules/multi-fovea/recording";
import { VisitJournal } from "../modules/multi-fovea/planner/journal";
import { openFovea } from "@src/viewer/source";
import { createFrameDecoder, splitCodecs } from "@src/viewer/decode";

const SOAK_MS = Number(process.env.SOAK_MS ?? 8_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const A = Aravis as unknown as {
  enableFakeCamera(): void;
  attachRawPipe(camera: unknown, pipeId: string): boolean;
  detachRawPipe(pipeId: string): boolean;
  attachRaw12pPipe(camera: unknown, pipeId: string): boolean;
  detachRaw12pPipe(pipeId: string): boolean;
  attachCompressPipe(src: string, id: string, options?: { level?: number }): boolean;
  detachCompressPipe(id: string): boolean;
  Camera: {
    list(): Promise<
      Array<{
        serial?: string;
        grab(t: number): Promise<{
          raw: { shape: number[]; channels?: number; BYTES_PER_ELEMENT: number };
          release?(): void;
        }>;
        release?(): void;
      }>
    >;
  };
};

describe("multi-fovea recording e2e soak (raw12p registry + zlib + visit journal)", () => {
  it(
    `records ~${SOAK_MS}ms with a compressed left stream, then decode-verifies`,
    { timeout: SOAK_MS + 60_000 },
    async () => {
      A.enableFakeCamera();
      const cams = await A.Camera.list();
      expect(cams.length).toBeGreaterThan(0);
      const camera = cams[0]!;

      // --- probe geometry (one grabbed frame; the fake negotiates Mono8) ----
      const probe = await camera.grab(2_000_000);
      const [Hh, Ww] = probe.raw.shape as [number, number];
      probe.release?.();

      // --- the REAL registry over the native raw12p taps --------------------
      const broker = asBroker(Pipe);
      const rawSeam: RawPipeSeam = {
        advertise: (spec) => broker.advertise(spec),
        unadvertise: (id) => (Pipe as unknown as { drop(id: string): void }).drop(id),
        attach: (kind, cam, id) =>
          void (kind === "raw12p" ? A.attachRaw12pPipe(cam, id) : A.attachRawPipe(cam, id)),
        detach: (kind, id) =>
          void (kind === "raw12p" ? A.detachRaw12pPipe(id) : A.detachRawPipe(id)),
      };
      const registry = createRawPipeRegistry(rawSeam);
      const compressSeam: CompressPipeSeam = {
        advertise: (spec) => broker.advertise(spec),
        unadvertise: (id) => (Pipe as unknown as { drop(id: string): void }).drop(id),
        attach: (src, id, opts) => void A.attachCompressPipe(src, id, opts),
        detach: (id) => void A.detachCompressPipe(id),
      };

      // Three raw12p taps off the one fake camera (bindings key by pipe id).
      const source = (serial: string) => ({
        serial,
        pixel_format: "Mono8",
        getFeatureInt: (n: string) => (n === "Width" ? Ww : Hh),
      });
      const finished: string[] = [];
      const rec = createMultiFoveaRecording({
        journal: new VisitJournal({ source: "simulation" }),
        cameras: () => ({
          L: { source: source("fake-l"), camera },
          C: { source: source("fake-c"), camera },
          R: { source: source("fake-r"), camera },
        }),
        wideCamera: () => ({ sensor_size: { width: Ww, height: Hh } }),
        rawPipes: registry,
        connect: (pipeId) => {
          const h = broker.connect(pipeId);
          return {
            shmName: h.shmName,
            spec: h.spec,
            release: () => void broker.disconnect(pipeId),
          };
        },
        compress: compressSeam,
        // The LEFT stream routes through the REAL CompressStream brick.
        compressStreams: () => ({ left: true, center: false, right: false }),
        readMethod: async () => "zlib",
        finished: (p) => void finished.push(p),
        telemetry: (patch) => {
          if (patch.recordingStreams && Object.keys(patch.recordingStreams).length)
            lastStats = patch.recordingStreams;
        },
      });
      let lastStats: unknown = null;

      const dir = await mkdtemp(join(tmpdir(), "mf-recording-soak-"));
      expect(await rec.start(join(dir, "0001"))).toBe(true);

      await sleep(SOAK_MS);
      console.log("[soak] final stream stats:", JSON.stringify(lastStats));
      expect(await rec.stop()).toBe(true);
      expect(finished.length).toBe(1);
      const foveaPath = finished[0]!;

      // Full teardown proof: registry refcounts at zero (producers retired).
      for (const s of ["fake-l", "fake-c", "fake-r"])
        expect(registry.refCount(`camera/${s}/raw12p`)).toBe(0);

      // --- decode-verify ------------------------------------------------------
      const src = await openFovea(foveaPath);
      try {
        const topics = src.channels.map((c) => c.topic);
        console.log("[soak] recorded channels:", JSON.stringify(topics));
        for (const expected of ["left", "center", "right"])
          expect(topics, `channel ${expected}`).toContain(expected);

        const byTopic = new Map(src.channels.map((c) => [c.topic, c]));
        // advert-verbatim metadata: the compressed stream carries the codec
        // suffix; every raw12p channel carries the injected significantBits.
        const left = byTopic.get("left")!;
        expect(left.metadata.pixelFormat).toBe("Mono8/zlib");
        expect(splitCodecs(left.metadata.pixelFormat)).toEqual({
          base: "Mono8",
          codecs: ["zlib"],
        });
        for (const t of ["left", "center", "right"])
          expect(byTopic.get(t)!.metadata.significantBits).toBe("8");

        const counts = new Map<string, number>();
        const leftPayloads: Uint8Array[] = [];
        const idToTopic = new Map(src.channels.map((c) => [c.id, c.topic]));
        for await (const msg of src.messages()) {
          const topic = idToTopic.get(msg.channelId)!;
          counts.set(topic, (counts.get(topic) ?? 0) + 1);
          if (topic === "left" && leftPayloads.length < 5)
            leftPayloads.push(msg.data.slice());
        }
        for (const t of ["left", "center", "right"])
          expect(counts.get(t) ?? 0, `frames on ${t}`).toBeGreaterThan(0);
        // the /zlib stream round-trips through the viewer decode path:
        // per-frame independent blobs inflate to the full packed frame, and the
        // channel-metadata-driven decoder reshapes them (pure JS for Mono8).
        expect(leftPayloads.length).toBeGreaterThan(0);
        for (const blob of leftPayloads) {
          expect(blob.byteLength).toBeLessThan(Ww * Hh + 64); // actually compressed
          expect(inflateSync(blob).byteLength).toBe(Ww * Hh);
        }
        const decodeLeft = await createFrameDecoder(left.metadata);
        const mat = decodeLeft(leftPayloads[0]!);
        expect(mat.byteLength).toBe(Ww * Hh);
        expect((mat as unknown as { shape: number[] }).shape).toEqual([Hh, Ww]);

      } finally {
        await src.close();
        camera.release?.();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
