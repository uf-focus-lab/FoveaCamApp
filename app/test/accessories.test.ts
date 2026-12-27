import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { snapshotPreviewCapture } from "@lib/capture-preview";
import { askAccessories, DESCRIBE_TIMEOUT_MS } from "@orchestrator/accessories";
import { createCaptureHelper } from "@orchestrator/capture-helper";
import { createCaptureNode } from "@orchestrator/capture-node";
import { createRecordingService } from "@orchestrator/recording-service";
import type { RecorderNodeHandle } from "@orchestrator/recorder-node";
import { buildCaptureWorker } from "./capture-worker-build";
import { fakeConnectors } from "./helpers/fake-connectors";

const pattern = { seed: 7, on: [1, 4] };
const peers = () => ({
  strip: { describe: () => pattern },
  table: { moveTo: () => null },
  broken: { describe: () => { throw Object.assign(new Error("No power."), { code: "no_power" }); } },
  slow: { describe: () => new Promise(() => {}) },
});

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });

describe("accessories' own descriptions", () => {
  it("asks every accessory that offers describe at once and records a failure as its fault", async () => {
    const started = performance.now();
    const report = await askAccessories(fakeConnectors(peers()).connectors);
    expect(performance.now() - started).toBeLessThan(2 * DESCRIBE_TIMEOUT_MS);
    expect(report!.peers).toEqual({
      strip: { answer: pattern },
      broken: { fault: { code: "no_power", message: "No power." } },
      slow: { fault: { code: "timeout", message: expect.any(String) } },
    });
    expect(await askAccessories(fakeConnectors({ table: { moveTo: () => null } }).connectors)).toBeNull();
  });

  it("saves the answers and the caller's note with a capture, and nothing when there is neither", async () => {
    const dir = await mkdtemp(join(tmpdir(), "accessories-capture-"));
    dirs.push(dir);
    const workerFile = await buildCaptureWorker();
    let accessories = fakeConnectors({ strip: { describe: () => pattern } });
    const helper = createCaptureHelper({
      connectors: () => accessories.connectors,
      createNode: options => createCaptureNode({ ...options, workerFile }),
      id: "capture/accessories-test",
      graphInputs: { single: "preview-only" }, camera: () => null, snapshot: () => null,
      recordingActive: () => false, telemetry: () => {},
    });
    try {
      const frame = { data: Uint8Array.of(1, 2, 3, 255).buffer, shape: [1, 1], channels: 4 };
      const preview = snapshotPreviewCapture({ left: frame, center: frame, right: frame });
      helper.build();
      const read = async (path: string) => JSON.parse(await readFile(join(path, "accessories.json"), "utf8"));
      const { path } = await helper.saveShot(join(dir, "shot"), { preview, note: '{"seed": 7}' });
      expect(await read(path)).toMatchObject({
        version: 1, mode: "preview", tag: null, note: '{"seed": 7}',
        requestedAtSteadyNs: expect.stringMatching(/^\d+$/), peers: { strip: { answer: pattern } },
      });
      accessories = fakeConnectors();
      await expect(read(await helper.quickCapture(join(dir, "bare"), preview))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await helper.stop(); }
  });

  it("writes the answers into a recording before it finalizes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "accessories-recording-"));
    dirs.push(dir);
    const events: string[] = [];
    const postAccessories = vi.fn((_event: unknown) => void events.push("accessories"));
    const postSettings = vi.fn();
    const service = createRecordingService({
      connectors: () => fakeConnectors(peers()).connectors,
      settings: (fn) => { fn({ rev: 3, set: { zoom: 2 } }); return () => void events.push("unfollowed"); },
      id: "recorder/test", ready: () => true, telemetry: () => {}, finished: () => {},
      acquire: () => ({ nodeOptions: { streams: {} }, release: () => {} }),
      createNode: () => ({
        filePath: "x", stats: () => ({}), postAccessories, postSettings,
        stop: async () => { events.push("stop"); return { messageCount: "0", chunkCount: 0, bytes: 0 }; },
      }) as unknown as RecorderNodeHandle,
    });
    await service.start(join(dir, "0001"));
    await service.stop();
    expect(events).toEqual(expect.arrayContaining(["accessories", "stop", "unfollowed"]));
    expect(events.at(-1)).toBe("stop");
    expect(postSettings.mock.calls).toEqual([[{ rev: 3, set: { zoom: 2 }, atSteadyNs: expect.stringMatching(/^\d+$/) }]]);
    expect(postAccessories.mock.calls[0]![0]).toMatchObject({ kind: "peers", peers: { strip: { answer: pattern }, slow: { fault: { code: "timeout" } } } });
  });
});
