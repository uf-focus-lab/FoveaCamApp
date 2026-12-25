import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { effectScope } from "vue";
import { createCaptureHelper, rawSingleShot, type CaptureAttachment } from "@orchestrator/capture-helper";
import type { CaptureNodeHandle } from "@orchestrator/capture-node";
import { snapshotPreviewCapture } from "@lib/capture-preview";
import Capture from "@src/capture";
import { createSaveRun } from "@lib/save-run";
import { createCheckerCollections } from "@modules/mirror-link/checker-collections";
import { fakeConnectors } from "./helpers/fake-connectors";
vi.mock("@lib/config.js", () => ({ useAppConfig: async () => ({ default_save_dir: "/configured" }) }));
function deferredRun(onRead: (resolve: (directory: string) => void) => void) {
  let directory = "";
  const run = createSaveRun("test", () => directory);
  return {
    ...run,
    readSaveRun: vi.fn(async (base?: string) => {
      directory = await new Promise<string>(onRead);
      return run.readSaveRun(base);
    }),
  };
}

const dirs: string[] = [];
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(dirs.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
async function directory() { const dir = await mkdtemp(join(tmpdir(), "quick-capture-test-")); dirs.push(dir); return dir; }
function setup(attachments?: (signal: AbortSignal) => CaptureAttachment | null | Promise<CaptureAttachment | null>) {
  const nodes: CaptureNodeHandle[] = [];
  const telemetry = vi.fn();
  const snapshot = vi.fn((reset, indexed) => rawSingleShot({ reset, indexed, stackCount: 3 }));
  const helper = createCaptureHelper({
    connectors: () => fakeConnectors().connectors, id: "capture/test",
    graphInputs: { single: "camera/raw" }, camera: () => null,
    snapshot, recordingActive: () => false, telemetry, attachments,
    createNode: (opts) => {
      const node: CaptureNodeHandle = {
        id: opts.id, capture: vi.fn(async () => ({ sensor: { held: true } })),
        stagePreview: vi.fn(async () => ({ left: {} })), publishPending: vi.fn(async () => ({ left: {} })),
        getPreview: vi.fn(async () => null),
        save: vi.fn(async () => {}), discard: vi.fn(async () => {}), stop: vi.fn(async () => {}),
      };
      nodes.push(node); return node;
    },
  });
  helper.build(); return { helper, nodes, telemetry, snapshot };
}
describe("quick capture", () => {
  it.each(["staged", "direct"])("starts %s raw acquisition while Checker samples are still pending", async mode => {
    let finishCollection!: (attachment: CaptureAttachment) => void;
    const attachment = { save: vi.fn(async () => {}), release: vi.fn() };
    const { helper, nodes, telemetry } = setup(() =>
      new Promise<CaptureAttachment>(resolve => { finishCollection = resolve; }));
    const path = join(await directory(), "raw");
    const capture = mode === "staged" ? helper.captureShot() : helper.quickCapture(path);
    const node = mode === "staged" ? nodes[0] : nodes[1];
    try {
      await vi.waitFor(() => expect(node.capture).toHaveBeenCalledOnce());
      expect(finishCollection).toBeTypeOf("function");
      expect(helper.capturing).toBe(true);
      expect(telemetry).not.toHaveBeenCalledWith(expect.objectContaining({ capture_meta: expect.anything() }));
      expect(node.publishPending).not.toHaveBeenCalled();
      finishCollection(attachment);
      await capture;
      if (mode === "staged") {
        expect(node.capture).toHaveBeenCalledWith(expect.objectContaining({ reset: true }), true);
        expect(node.publishPending).toHaveBeenCalledOnce();
        expect(attachment.release).not.toHaveBeenCalled();
      } else {
        expect(node.save).toHaveBeenCalledWith(path, "png");
        expect(node.stop).toHaveBeenCalledOnce();
        expect(attachment.release).toHaveBeenCalledOnce();
      }
    } finally {
      finishCollection?.(attachment);
      await helper.stop();
    }
  });

  it("cancels pending Checker sampling when base acquisition fails", async () => {
    const canceled = vi.fn();
    const { helper, nodes } = setup(signal => new Promise<null>(resolve => {
      signal.addEventListener("abort", () => { canceled(); resolve(null); }, { once: true });
    }));
    vi.mocked(nodes[0].capture).mockRejectedValueOnce(new Error("Base exposure failed"));
    try {
      await expect(helper.captureShot()).rejects.toThrow("Base exposure failed");
      expect(canceled).toHaveBeenCalledOnce();
      expect(nodes[0].discard).toHaveBeenCalledWith(true);
      expect(nodes[0].publishPending).not.toHaveBeenCalled();
      expect(helper.capturing).toBe(false);
    } finally {
      await helper.stop();
    }
  });

  it("saves a private fresh PNG to a unique directory and preserves pending resources", async () => {
    const { helper, nodes, telemetry } = setup();
    await helper.captureShot(4); telemetry.mockClear();
    const path = join(await directory(), "0001"); await mkdir(path);
    const saved = await helper.quickCapture(path);
    expect(saved).toBe(`${path}-2`);
    expect(nodes[1].id).toBe("capture/test/quick");
    expect(nodes[1].capture).toHaveBeenCalledWith(expect.objectContaining({ reset: true, indexed: false, stackCount: 3 }), true);
    expect(nodes[1].save).toHaveBeenCalledWith(saved, "png");
    expect(nodes[1].stop).toHaveBeenCalledOnce();
    expect(nodes[0].save).not.toHaveBeenCalled(); expect(nodes[0].discard).not.toHaveBeenCalled();
    expect(telemetry.mock.calls).toEqual([[{ captureBusy: true }], [{ captureBusy: false }]]);
    await helper.save("pending", "tiff"); expect(nodes[0].save).toHaveBeenCalledWith("pending", "tiff");
  });
  it("tracks save completion for teardown, excludes overlapping shots, and cleans up failure", async () => {
    const { helper, nodes } = setup();
    let release!: () => void;
    const pending = helper.quickCapture(join(await directory(), "0001"));
    vi.mocked(nodes[1].save).mockImplementation(() => new Promise<void>((_resolve, reject) => { release = () => reject(new Error("disk full")); }));
    await vi.waitFor(() => expect(nodes[1].save).toHaveBeenCalled());
    expect(helper.capturing).toBe(true);
    await expect(helper.captureShot()).rejects.toThrow("already in progress");
    await expect(helper.quickCapture("other")).rejects.toThrow("already in progress");
    const releaseCamera = vi.fn();
    let drained = false;
    const drain = (async () => {
      await helper.activeCapture;
      await helper.stop();
      releaseCamera();
      drained = true;
    })();
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(nodes[0].stop).not.toHaveBeenCalled();
    const outcome = expect(pending).rejects.toThrow("disk full");
    release(); await Promise.all([drain, outcome]);
    expect(nodes[0].stop).toHaveBeenCalledOnce();
    expect(releaseCamera).toHaveBeenCalledOnce();
    expect(drained).toBe(true);
    await expect(helper.activeCapture).resolves.toBeUndefined();
    expect(nodes[1].stop).toHaveBeenCalledOnce(); expect(helper.capturing).toBe(false);
  });
  it("stages MirrorLink pixels without a raw shot or replacing held preview", async () => {
    const { helper, nodes, snapshot } = setup();
    const frame = { data: new Uint8Array([1, 2, 3, 255]).buffer, shape: [1, 1], channels: 4 };
    const preview = snapshotPreviewCapture({ left: frame, center: frame, right: frame });
    await helper.quickCapture(join(await directory(), "0001"), preview);
    expect(snapshot).not.toHaveBeenCalled(); expect(nodes[1].capture).not.toHaveBeenCalled();
    expect(nodes[1].stagePreview).toHaveBeenCalledWith(preview, true); expect(nodes[0].stagePreview).not.toHaveBeenCalled();
  });
  it("collects fresh eye bundles for staged and direct saves as lossless 16-bit PNGs", async () => {
    const collections = createCheckerCollections(() => {});
    let sequence = 40;
    const { helper, nodes, snapshot, telemetry } = setup(() => {
      const seq = ++sequence;
      return collections.collect((["L", "R"] as const).map(side => ({
        side, count: 1, metadata: { context: side },
        current: () => true,
        sample: async () => ({
          role: side, channels: 4,
          pixels: side === "L" ? Uint8Array.of(seq, 2, 3, 255) : Uint16Array.of(seq * 16 + 1, 400, 500, 65535),
          sourceSignificantBits: side === "R" ? 12 : undefined,
          readout: { ok: true, cells: [], source: {
            contextId: side, layoutId: 2, seq, seqExact: String(seq),
            width: 1, height: 1, originX: 0, originY: 0,
          } },
        }),
      })));
    });
    try {
      const frame = { data: Uint8Array.of(1, 2, 3, 255).buffer, shape: [1, 1], channels: 4 };
      const preview = snapshotPreviewCapture({ left: frame, center: frame, right: frame });
      await helper.stagePreviewCapture(preview);
      expect(telemetry).toHaveBeenCalledWith({
        capture_meta: expect.objectContaining({
          "checker-L": expect.objectContaining({ count: 1 }),
          "checker-R": expect.objectContaining({ count: 1 }),
        }),
      });
      const path = await directory();
      const saved = await helper.quickCapture(join(path, "quick"), preview);
      const previewPath = join(path, "staged");
      await helper.save(previewPath, "png");
      expect(nodes[0].save).toHaveBeenCalledWith(previewPath, "png", true);
      expect(nodes[1].save).toHaveBeenCalledWith(saved, "png", true);
      for (const [output, seq] of [[saved, 42], [previewPath, 41]] as const) {
        for (const side of ["L", "R"] as const) {
          const folder = join(output, `checker-${side}`);
          const png = await readFile(join(folder, "01.png"));
          expect(png[24]).toBe(16);
          expect(png[25]).toBe(6);
          const offset = png.indexOf("IDAT");
          const bytes = png.readUInt32BE(offset - 4);
          // The first pixel of the first scanline has zero PNG filter predictors.
          expect([...inflateSync(png.subarray(offset + 4, offset + 4 + bytes)).subarray(1)])
            .toEqual(side === "L" ? [seq, seq, 2, 2, 3, 3, 255, 255] : [2, (seq * 16 + 1) % 256, 1, 144, 1, 244, 255, 255]);
          const meta = JSON.parse(await readFile(join(folder, "01.json"), "utf8"));
          expect(meta).toMatchObject({
            source_bit_depth: side === "L" ? 8 : 16, png_bit_depth: 16, sample_scale: side === "L" ? 257 : 1,
            readout: { source: { seqExact: String(seq) } },
          });
          expect(meta.source_significant_bits).toBe(side === "R" ? 12 : undefined);
        }
      }
      expect(snapshot).not.toHaveBeenCalled();
      expect(nodes.every(node => vi.mocked(node.capture).mock.calls.length === 0)).toBe(true);
    } finally {
      await helper.stop();
      await collections.close();
    }
  });

  it("settles a canceled collection with only its valid samples and releases the spool", async () => {
    const progress = vi.fn();
    const spool = await directory();
    const collections = createCheckerCollections(value => {
      progress(value);
      if (value.L?.count === 1) collections.cancel("L");
    }, spool);
    const attachment = await collections.collect([{
      side: "L", count: 2, metadata: { scan: "sawtooth" },
      current: () => true,
      sample: async () => ({
        role: "L", channels: 1, pixels: Uint8Array.of(19),
        readout: { ok: true, cells: [], source: {
          contextId: "L", layoutId: 2, seq: 42, seqExact: "42", width: 1, height: 1, originX: 0, originY: 0,
        } },
      }),
    }]);
    expect(progress.mock.lastCall).toEqual([{ L: null, R: null }]);
    const path = await directory();
    await attachment!.save(path);
    expect(attachment?.manifest?.["checker-L"])
      .toMatchObject({ count: 1, requested: 2, error: "Checker source or settings changed" });
    const summary = JSON.parse(await readFile(join(path, "checker-L", "collection.json"), "utf8"));
    expect(summary.frames).toEqual(["01.json"]);
    attachment!.release();
    await collections.close();
    expect(await readdir(spool)).toEqual([]);
  });

  it("retains the current preview when asynchronous attachments fail", async () => {
    const release = vi.fn();
    const attachment = { save: vi.fn(async () => {}), release };
    const createAttachment = vi.fn()
      .mockResolvedValueOnce(attachment)
      .mockRejectedValueOnce(new Error("Capture storage unavailable"))
      .mockRejectedValueOnce(new Error("Capture storage unavailable"));
    const { helper, nodes } = setup(createAttachment);
    const frame = { data: Uint8Array.of(1, 2, 3, 255).buffer, shape: [1, 1], channels: 4 };
    const preview = snapshotPreviewCapture({ left: frame, center: frame, right: frame });
    await helper.stagePreviewCapture(preview);
    await expect(helper.stagePreviewCapture(preview)).rejects.toThrow("Capture storage unavailable");
    await expect(helper.quickCapture(join(await directory(), "quick"), preview)).rejects.toThrow("Capture storage unavailable");
    expect(helper.capturing).toBe(false);
    expect(nodes[0].stagePreview).toHaveBeenCalledTimes(2);
    expect(nodes[0].publishPending).toHaveBeenCalledOnce();
    expect(nodes[0].discard).toHaveBeenCalledWith(true);
    expect(release).not.toHaveBeenCalled();
    await helper.discard();
    expect(release).toHaveBeenCalledOnce();
    await helper.stop();
  });

  it("copies MirrorLink pixels before asynchronous default-path resolution", async () => {
    let resolveDefault!: (path: string) => void;
    vi.stubGlobal("window", { foveaBridge: {
      ...deferredRun(resolve => { resolveDefault = resolve; }),
      resolvePath: async (...parts: string[]) => parts.join("/"),
    } });
    const frame = { data: new Uint8Array([1, 2, 3, 255]).buffer, shape: [1, 1], channels: 4 };
    const stage = vi.fn(); const call = vi.fn().mockResolvedValue("saved");
    const matrix=[[.12345678912345678]];
    let checker = true;
    const scope = effectScope();
    const cap = scope.run(() => new Capture({ call } as never, "mirror-link", {
      source: async () => { const shown = { ...frame, data: frame.data.slice(0) }; return { left: shown, center: shown, right: shown }; }, stage,
      png16: () => checker,
      artifacts: () => { const content = JSON.stringify(matrix); return () => [{name:"left.decoder.json",content},{name:"left.decoder.svg",content:"<svg/>"}]; },
    }))!;
    try {
      const saving = cap.quickSave();
      checker = false;
      matrix[0][0]=.9;
      new Uint8Array(frame.data).fill(0);
      await vi.waitFor(() => expect(resolveDefault).toBeTypeOf("function"));
      resolveDefault("/configured"); await saving;
      expect(call).toHaveBeenCalledOnce();
      const [command, payload] = call.mock.calls[0];
      expect(command).toBe("quickCapture");
      expect(payload.preview.png16).toBe(true);
      expect([...new Uint8Array(payload.preview.frames.left.data)]).toEqual([1, 2, 3, 255]);
      expect(JSON.parse(payload.preview.artifacts[0].content)).toEqual([[.12345678912345678]]);
      expect(payload.preview.artifacts[1].name).toBe("left.decoder.svg");
      expect(stage).not.toHaveBeenCalled();
      await cap.capture();
      expect(stage).toHaveBeenCalledOnce();
      expect(stage.mock.calls[0][0].png16).toBe(false);
      expect(JSON.parse(stage.mock.calls[0][0].artifacts[0].content)).toEqual([[.9]]);
      expect(stage.mock.calls[0][0].artifacts[1].name).toBe("left.decoder.svg");
    } finally { scope.stop(); }
  });
  it("awaits configured defaults and advances sequence only on successful save", async () => {
    let resolveDefault!: (path: string) => void;
    const run = deferredRun(resolve => { resolveDefault = resolve; });
    const resolvePath = vi.fn(async (...parts: string[]) => parts.join("/"));
    vi.stubGlobal("window", { foveaBridge: { ...run, resolvePath } });
    const call = vi.fn().mockResolvedValue("saved"); const scope = effectScope();
    const cap = scope.run(() => new Capture({ call } as never, "test"))!;
    try {
      const pending = cap.quickSave();
      await vi.waitFor(() => expect(run.readSaveRun).toHaveBeenCalledWith("/configured"));
      expect(call).not.toHaveBeenCalled(); resolveDefault("/configured/default");
      expect(await pending).toBe("saved");
      expect(call).toHaveBeenCalledWith("quickCapture", { path: "/configured/default/0001", preview: undefined });
      expect(cap.sequence).toBe("0002"); call.mockRejectedValueOnce(new Error("save failed"));
      await expect(cap.quickSave()).rejects.toThrow("save failed"); expect(cap.sequence).toBe("0002");
      await run.commitSaveRun({ kind: "recording", sequence: "1", directory: "/custom" });
      await cap.quickSave();
      expect(resolvePath).toHaveBeenLastCalledWith("/custom", "0002");
    } finally { scope.stop(); }
  });
});
