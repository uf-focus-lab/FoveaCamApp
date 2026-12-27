// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The generic raw-stream recording facility + the app-level
// `record_compression` routing, over the in-memory graph.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createRawRecording,
  type RawRecordingDeps,
} from "@orchestrator/raw-recording";
import { graphReport } from "@orchestrator/graph";
import type { RawGeometrySource } from "@orchestrator/pipe-spec";
import type { RecordCompression } from "@orchestrator/record-compression";
import type {
  RecorderNodeOptions,
  RecorderNodeHandle,
} from "@orchestrator/recorder-node";
import { fakeConnectors } from "./helpers/fake-connectors";

// --- fakes -------------------------------------------------------------------

function fakeNodeFactory() {
  const nodes: Array<{ options: RecorderNodeOptions; stopped: boolean }> = [];
  const createNode = (options: RecorderNodeOptions): RecorderNodeHandle => {
    const node = { options, stopped: false };
    nodes.push(node);
    return {
      id: options.id,
      filePath: join(options.path, "recording.fovea"),
      stats: () => ({}),
      addStream: () => {},
      removeStream: () => {},
      addDataStream: () => {},
      removeDataStream: () => {},
      postData: () => {},
      stop: async () => {
        node.stopped = true;
        return { messageCount: "0", chunkCount: 0, bytes: 0 };
      },
    };
  };
  return { createNode, nodes };
}

// A 12p camera → the unpacked raw pipe is U16 with significantBits 12.
const camera = (serial: string): RawGeometrySource => ({
  serial,
  pixel_format: "BayerRG12p",
  getFeatureInt: (n: string) => (n === "Width" ? 640 : 480),
});

function makeDeps(overrides: Partial<RawRecordingDeps> = {}) {
  const { createNode, nodes } = fakeNodeFactory();
  const telemetry: unknown[] = [];
  const deps: RawRecordingDeps = {
    settings: () => () => {}, connectors: () => fakeConnectors().connectors, id: "recorder/test-app",
    streams: () => ({ left: camera("SL"), center: camera("SC"), right: camera("SR") }),
    finished: () => {},
    telemetry: (patch) => void telemetry.push(patch),
    createNode,
    readMethod: async (): Promise<RecordCompression> => "none",
    ...overrides,
  };
  return { deps, nodes, telemetry };
}

const kinds = () => graphReport().map(({ kind }) => kind);
const tmp = () => join(tmpdir(), `raw-rec-${Math.random().toString(36).slice(2)}`);

// --- tests -------------------------------------------------------------------

describe("raw recording facility — record_compression routing", () => {
  it("method 'none': records the raw nodes verbatim", async () => {
    const { deps, nodes } = makeDeps();
    const rec = createRawRecording(deps);
    expect(await rec.start(tmp())).toBe(true);
    const { streams } = nodes[0]!.options;
    expect(Object.values(streams).map(({ pipeId }) => pipeId)).toEqual(["camera/SL/raw", "camera/SC/raw", "camera/SR/raw"]);
    expect(streams.left!.spec).toMatchObject({ pixelFormat: "BayerRG12p", dtype: "U16", significantBits: 12 });
    expect(kinds()).toEqual(["camera", "raw", "camera", "raw", "camera", "raw"]);
    await rec.stop();
    expect(graphReport()).toEqual([]);
  });

  it("method 'zlib': records every stream through its compressor", async () => {
    const { deps, nodes } = makeDeps({ readMethod: async () => "zlib" });
    const rec = createRawRecording(deps);
    await rec.start(tmp());
    const { streams } = nodes[0]!.options;
    expect(Object.values(streams).map(({ pipeId }) => pipeId)).toEqual(["camera/SL/raw/zlib", "camera/SC/raw/zlib", "camera/SR/raw/zlib"]);
    expect(streams.left!.spec).toMatchObject({ pixelFormat: "BayerRG12p/zlib", significantBits: 12 });
    expect(graphReport().find(({ id }) => id === "camera/SL/raw/zlib")).toMatchObject({ kind: "compress", inputs: [{ from: "camera/SL/raw" }] });
    await rec.stop();
    expect(graphReport()).toEqual([]);
  });

  it("reads the method at each start (a config change applies to the NEXT recording)", async () => {
    let method: RecordCompression = "none";
    const { deps, nodes } = makeDeps({ readMethod: async () => method });
    const rec = createRawRecording(deps);
    await rec.start(tmp());
    await rec.stop();
    method = "zlib";
    await rec.start(tmp());
    expect(nodes.map(({ options }) => options.streams.left!.pipeId)).toEqual(["camera/SL/raw", "camera/SL/raw/zlib"]);
    await rec.stop();
  });

  it("a camera that fails leaves nothing declared", async () => {
    const { deps, nodes } = makeDeps({
      streams: () => ({
        left: camera("SL"),
        right: {
          serial: "SR",
          pixel_format: "BayerRG12p",
          getFeatureInt: () => {
            throw new Error("camera gone");
          },
        },
      }),
    });
    await expect(createRawRecording(deps).start(tmp())).rejects.toThrow("camera gone");
    expect(graphReport()).toEqual([]);
    expect(nodes).toHaveLength(0);
  });
});
