// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { McapWriter } from "@mcap/core";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi, onTestFinished } from "vitest";
import {
  createMultiFoveaRecording,
  type MultiFoveaRecordingDeps,
} from "../modules/multi-fovea/recording";
import {
  createRawPipeRegistry,
  type RawPipeSeam,
} from "@orchestrator/raw-pipe";
import type { CompressPipeSeam } from "@orchestrator/compress-pipe";
import type { RecordCompression } from "@orchestrator/record-compression";
import type {
  RecorderNodeOptions,
  RecorderNodeHandle,
  RecorderPipeConnection,
} from "@orchestrator/recorder-node";
import { fakeConnectors } from "./helpers/fake-connectors";

// --- fakes -------------------------------------------------------------------

function fakeRegistry() {
  const log: string[] = [];
  const seam: RawPipeSeam = {
    advertise: (spec) => (log.push(`advertise:${spec.id}`), 1),
    unadvertise: (id) => void log.push(`unadvertise:${id}`),
    attach: (kind, _cam, id) => void log.push(`attach:${kind}:${id}`),
    detach: (kind, id) => void log.push(`detach:${kind}:${id}`),
  };
  return { registry: createRawPipeRegistry(seam), log };
}

function fakeCompress() {
  const log: string[] = [];
  const seam: CompressPipeSeam = {
    advertise: (spec) => (log.push(`advertise:${spec.id}:${spec.pixelFormat}`), 1),
    unadvertise: (id) => void log.push(`unadvertise:${id}`),
    attach: (src, id) => void log.push(`attach:${src}->${id}`),
    detach: (id) => void log.push(`detach:${id}`),
  };
  return { seam, log };
}

function fakeNodeFactory(incomplete = false) {
  const nodes: RecorderNodeOptions[] = [];
  const rosters: unknown[] = [];
  const createNode = (options: RecorderNodeOptions): RecorderNodeHandle => {
    nodes.push(options);
    const filePath = options.path + ".fcap";
    return {
      id: options.id,
      filePath,
      stats: () => Object.fromEntries(Object.keys(options.streams).map(key =>
        [key, { frames: 0, dropped: 0, fps: 0, bytes: 0 }])),
      addStream() {},
      removeStream() {},
      addDataStream() {},
      removeDataStream() {},
      postData() {},
      postRoster(roster) { rosters.push(roster); },
      async stop() {
        const buffers: Buffer[] = [];
        if (!incomplete) {
          const writer = new McapWriter({ writable: {
            write: async chunk => { buffers.push(Buffer.from(chunk)); },
            position: () => BigInt(buffers.reduce((n, b) => n + b.length, 0)),
          } });
          await writer.start({ profile: "", library: "test" });
          await writer.end();
        }
        const container = Buffer.concat(buffers);
        await writeFile(filePath, container);
        return { messageCount: "0", chunkCount: 0, bytes: container.length };
      },
    };
  };
  return { createNode, nodes, rosters };
}

const camera = (serial: string) => ({
  source: {
    serial,
    pixel_format: "BayerRG12p",
    getFeatureInt: (n: string) => (n === "Width" ? 640 : 480),
  },
  camera: { native: serial },
});

function makeDeps(overrides: Partial<MultiFoveaRecordingDeps> = {}) {
  const { registry } = fakeRegistry();
  const { createNode, nodes, rosters } = fakeNodeFactory();
  const finished: string[] = [];
  const telemetry: unknown[] = [];
  const deps: MultiFoveaRecordingDeps = {
    connectors: () => fakeConnectors().connectors,
    targetOf: record => record.visitId === 4 ? "A" : null,
    cameras: () => ({ L: camera("SL"), C: camera("SC"), R: camera("SR") }),
    wideCamera: () => ({ sensor_size: { width: 640, height: 480 } }),
    rawPipes: registry,
    connect: (pipeId): RecorderPipeConnection => ({
      shmName: `shm:${pipeId}`,
      spec: {
        pixelFormat: "BayerRG12p",
        dtype: "U8",
        width: 640,
        height: 480,
        channels: 1,
        bytesPerFrame: 960 * 480,
        stride: 960,
      },
      release: () => {},
    }),
    compressStreams: () => ({ left: false, center: false, right: false }),
    readMethod: async (): Promise<RecordCompression> => "zlib",
    finished: (p) => void finished.push(p),
    telemetry: (patch) => void telemetry.push(patch),
    createNode,
    ...overrides,
  };
  return { deps, registry, nodes, finished, telemetry, rosters };
}

async function recordingPath() {
  const dir = await mkdtemp(join(tmpdir(), "mfr-test-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "001");
}

describe("multi-fovea recording controller", () => {
  it("protects existing containers from direct startRecording calls", async () => {
    const base = await recordingPath();
    const { deps, registry, nodes } = makeDeps();
    const rec = createMultiFoveaRecording(deps);
    await writeFile(base + ".fcap", "existing");
    await expect(rec.start(base)).rejects.toThrow("already exists");
    expect(await readFile(base + ".fcap", "utf8")).toBe("existing");
    expect(nodes).toHaveLength(0);
    expect(registry.refCount("camera/SL/raw12p")).toBe(0);
  });

  it("releases pipes on a failed start and records on a retry", async () => {
    const base = await recordingPath();
    const { createNode } = fakeNodeFactory();
    const { deps, registry, finished } = makeDeps({
      createNode: vi.fn(createNode).mockImplementationOnce(() => { throw new Error("open failed"); }),
    });
    const rec = createMultiFoveaRecording(deps);
    await expect(rec.start(base)).rejects.toThrow("open failed");
    for (const serial of ["SL", "SC", "SR"])
      expect(registry.refCount("camera/" + serial + "/raw12p")).toBe(0);
    expect(await rec.start(base)).toBe(true);
    await rec.stop();
    expect(finished).toEqual([base + ".fcap"]);
  });

  it("maps exposures to targets and posts the roster on start and on every change", async () => {
    const { deps, nodes, rosters } = makeDeps();
    const rec = createMultiFoveaRecording(deps);
    const roster = { targets: [{ id: "A", label: "Ring", enabled: true, eyes: "both" as const }] };
    rec.roster(roster);
    await rec.start(await recordingPath());
    expect(nodes[0]!.exposures?.targetOf?.({ visitId: 4 } as never)).toBe("A");
    const paused = { targets: [{ ...roster.targets[0], enabled: false }] };
    rec.roster(paused);
    await rec.stop();
    rec.roster({ targets: [] });
    expect(rosters).toEqual([roster, paused]);
  });

  it("acquires the three raw12p pipes and wires the recorder streams", async () => {
    const { deps, registry, nodes, finished } = makeDeps();
    const rec = createMultiFoveaRecording(deps);
    const base = await recordingPath();
    expect(await rec.start(base)).toBe(true);
    expect(registry.refCount("camera/SL/raw12p")).toBe(1);
    expect(registry.refCount("camera/SC/raw12p")).toBe(1);
    expect(registry.refCount("camera/SR/raw12p")).toBe(1);
    expect(nodes[0]!.maxQueuedFrames).toBe(32);
    const streams = nodes[0]!.streams;
    expect(streams.left!.pipeId).toBe("camera/SL/raw12p");
    expect(streams.center!.pipeId).toBe("camera/SC/raw12p");
    expect(streams.right!.pipeId).toBe("camera/SR/raw12p");
    // Wide singleton rides through.
    expect(nodes[0]!.cameraMatrix).toEqual({
      sensor_size: { width: 640, height: 480 },
    });
    await rec.stop();
    expect(finished).toEqual([base + ".fcap"]);
    expect(registry.refCount("camera/SL/raw12p")).toBe(0);
  });

  it("routes a flagged stream through the /zlib sibling with injected significantBits", async () => {
    const compress = fakeCompress();
    const { deps, nodes } = makeDeps({
      compress: compress.seam,
      compressStreams: () => ({ left: true, center: false, right: false }),
    });
    const rec = createMultiFoveaRecording(deps);
    await rec.start(await recordingPath());
    const node = nodes[0]!;
    // The recorder consumes the sibling INSTEAD (zero extra config).
    expect(node.streams.left!.pipeId).toBe("camera/SL/raw12p/zlib");
    expect(node.streams.center!.pipeId).toBe("camera/SC/raw12p");
    expect(compress.log).toContain(
      "advertise:camera/SL/raw12p/zlib:BayerRG12p/zlib",
    );
    expect(compress.log).toContain("attach:camera/SL/raw12p->camera/SL/raw12p/zlib");
    // The wrapped connect injects the JS-side significantBits for
    // BOTH the raw and the compressed pipes (the native spec drops it).
    const conn = node.connect("camera/SL/raw12p/zlib");
    expect(conn.spec.significantBits).toBe(12);
    const raw = node.connect("camera/SC/raw12p");
    expect(raw.spec.significantBits).toBe(12);
    await rec.stop();
    // Teardown order: brick detached + sibling unadvertised on stop.
    expect(compress.log).toContain("detach:camera/SL/raw12p/zlib");
    expect(compress.log).toContain("unadvertise:camera/SL/raw12p/zlib");
  });

  it("method 'none' gates every switch off — an ON stream still records raw (no /zlib)", async () => {
    const compress = fakeCompress();
    const { deps, nodes } = makeDeps({
      compress: compress.seam,
      compressStreams: () => ({ left: true, center: true, right: true }),
      readMethod: async () => "none",
    });
    const rec = createMultiFoveaRecording(deps);
    await rec.start(await recordingPath());
    const node = nodes[0]!;
    expect(node.streams.left!.pipeId).toBe("camera/SL/raw12p");
    expect(node.streams.center!.pipeId).toBe("camera/SC/raw12p");
    expect(node.streams.right!.pipeId).toBe("camera/SR/raw12p");
    // No brick was ever advertised/attached.
    expect(compress.log).toEqual([]);
    await rec.stop();
  });
});
