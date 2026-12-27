// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { McapWriter } from "@mcap/core";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import {
  createMultiFoveaRecording,
  type MultiFoveaRecordingDeps,
} from "../modules/multi-fovea/recording";
import { applyGraph, graphReport, setGraph } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";
import { multiFoveaGraph } from "../modules/multi-fovea/graph";
import type { RecordCompression } from "@orchestrator/record-compression";
import type {
  RecorderNodeOptions,
  RecorderNodeHandle,
} from "@orchestrator/recorder-node";
import { fakeConnectors } from "./helpers/fake-connectors";

// --- fakes -------------------------------------------------------------------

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
  serial,
  pixel_format: "BayerRG12p",
  getFeatureInt: (n: string) => (n === "Width" ? 640 : 480),
});
const raws = () => graphReport().filter(({ kind }) => kind === "raw12p" || kind === "compress").map(({ id }) => id).sort();
const RAW12P = ["camera/SC/raw12p", "camera/SL/raw12p", "camera/SR/raw12p"];
beforeEach(() => setGraph(memoryGraph()));

function makeDeps(overrides: Partial<MultiFoveaRecordingDeps> = {}) {
  const { createNode, nodes, rosters } = fakeNodeFactory();
  const finished: string[] = [];
  const telemetry: unknown[] = [];
  const deps: MultiFoveaRecordingDeps = {
    settings: () => () => {}, connectors: () => fakeConnectors().connectors,
    cameras: () => ({ L: camera("SL"), C: camera("SC"), R: camera("SR") }),
    wideCamera: () => ({ sensor_size: { width: 640, height: 480 } }),
    compressStreams: () => ({ left: false, center: false, right: false }),
    readMethod: async (): Promise<RecordCompression> => "zlib",
    finished: (p) => void finished.push(p),
    telemetry: (patch) => void telemetry.push(patch),
    createNode,
    ...overrides,
  };
  return { deps, nodes, finished, telemetry, rosters };
}

async function recordingPath() {
  const dir = await mkdtemp(join(tmpdir(), "mfr-test-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "001");
}

describe("multi-fovea recording controller", () => {
  it("protects existing containers from direct startRecording calls", async () => {
    const base = await recordingPath();
    const { deps, nodes } = makeDeps();
    const rec = createMultiFoveaRecording(deps);
    await writeFile(base + ".fcap", "existing");
    await expect(rec.start(base)).rejects.toThrow("already exists");
    expect(await readFile(base + ".fcap", "utf8")).toBe("existing");
    expect(nodes).toHaveLength(0);
    expect(raws()).toEqual([]);
  });

  it("releases pipes on a failed start and records on a retry", async () => {
    const base = await recordingPath();
    const { createNode } = fakeNodeFactory();
    const { deps, finished } = makeDeps({
      createNode: vi.fn(createNode).mockImplementationOnce(() => { throw new Error("open failed"); }),
    });
    const rec = createMultiFoveaRecording(deps);
    await expect(rec.start(base)).rejects.toThrow("open failed");
    expect(raws()).toEqual([]);
    expect(await rec.start(base)).toBe(true);
    await rec.stop();
    expect(finished).toEqual([base + ".fcap"]);
  });

  it("maps exposures to targets and posts the roster on start and on every change", async () => {
    const { deps, nodes, rosters } = makeDeps();
    const rec = createMultiFoveaRecording(deps);
    const roster = { targets: [{ id: "A", label: "Ring", enabled: true, eyes: "both" as const }] };
    rec.roster(roster);
    rec.nameVisit(4, "A");
    await rec.start(await recordingPath());
    expect(nodes[0]!.exposures?.visits).toEqual(new Map([[4, "A"]]));
    const paused = { targets: [{ ...roster.targets[0], enabled: false }] };
    rec.roster(paused);
    await rec.stop();
    rec.roster({ targets: [] });
    expect(rosters).toEqual([roster, paused]);
  });

  it("acquires the three raw12p pipes and wires the recorder streams", async () => {
    const { deps, nodes, finished } = makeDeps();
    const rec = createMultiFoveaRecording(deps);
    const base = await recordingPath();
    expect(await rec.start(base)).toBe(true);
    expect(raws()).toEqual(RAW12P);
    expect(nodes[0]!.maxQueuedFrames).toBe(32);
    const streams = nodes[0]!.streams;
    expect(streams.left).toMatchObject({ pipeId: "camera/SL/raw12p", spec: { significantBits: 12, stride: 960 } });
    expect(streams.center!.pipeId).toBe("camera/SC/raw12p");
    expect(streams.right!.pipeId).toBe("camera/SR/raw12p");
    // Wide singleton rides through.
    expect(nodes[0]!.cameraMatrix).toEqual({
      sensor_size: { width: 640, height: 480 },
    });
    await rec.stop();
    expect(finished).toEqual([base + ".fcap"]);
    expect(raws()).toEqual([]);
  });

  it("routes a flagged stream through the /zlib sibling with the sensor's significant bits", async () => {
    const { deps, nodes } = makeDeps({
      compressStreams: () => ({ left: true, center: false, right: false }),
    });
    const rec = createMultiFoveaRecording(deps);
    await rec.start(await recordingPath());
    const node = nodes[0]!;
    // The recorder consumes the sibling INSTEAD (zero extra config).
    expect(node.streams.left!.pipeId).toBe("camera/SL/raw12p/zlib");
    expect(node.streams.center!.pipeId).toBe("camera/SC/raw12p");
    expect(node.streams.left!.spec).toMatchObject({ pixelFormat: "BayerRG12p/zlib", significantBits: 12 });
    expect(node.streams.center!.spec).toMatchObject({ pixelFormat: "BayerRG12p", significantBits: 12 });
    expect(raws()).toEqual(["camera/SC/raw12p", "camera/SL/raw12p", "camera/SL/raw12p/zlib", "camera/SR/raw12p"]);
    await rec.stop();
    expect(raws()).toEqual([]);
  });

  it("method 'none' gates every switch off — an ON stream still records raw (no /zlib)", async () => {
    const { deps, nodes } = makeDeps({
      compressStreams: () => ({ left: true, center: true, right: true }),
      readMethod: async () => "none",
    });
    const rec = createMultiFoveaRecording(deps);
    await rec.start(await recordingPath());
    const node = nodes[0]!;
    expect(node.streams.left!.pipeId).toBe("camera/SL/raw12p");
    expect(node.streams.center!.pipeId).toBe("camera/SC/raw12p");
    expect(node.streams.right!.pipeId).toBe("camera/SR/raw12p");
    expect(raws()).toEqual(RAW12P);
    await rec.stop();
  });

  it("keeps recording through the nodes of a tour that starts and ends", async () => {
    const cameras = { L: camera("SL"), C: camera("SC"), R: camera("SR") };
    const leases = Object.fromEntries(Object.entries(cameras).map(([role, camera]) => [role, { camera }]));
    const triple = { leases, undistort: { calibration: {} } } as never;
    const live = () => Object.fromEntries(graphReport().map(({ id, epoch }) => [id, epoch]));
    applyGraph("multi-fovea", multiFoveaGraph(triple, false));
    expect(graphReport().find(({ kind }) => kind === "multi-track")?.inputs).toMatchObject([{ from: "camera/SC" }]);
    const { deps } = makeDeps({ cameras: () => cameras });
    const rec = createMultiFoveaRecording(deps);
    await rec.start(await recordingPath());
    const before = live();
    applyGraph("multi-fovea", multiFoveaGraph(triple, true));
    expect(live()).toEqual(before);
    applyGraph("multi-fovea", multiFoveaGraph(triple, false));
    expect(live()).toEqual(before);
    await rec.stop();
    expect(raws()).toEqual([]);
  });
});
