import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { snapshotPreviewCapture, type PreviewCaptureFrames } from "@lib/capture-preview";
import { createCaptureHelper } from "@orchestrator/capture-helper";
import { createCaptureNode } from "@orchestrator/capture-node";
import Capture from "@src/capture";
import { fakeConnectors } from "./helpers/fake-connectors";

vi.mock("@lib/save-path", () => ({
  SavePath: class { constructor(public namespace: string) {} },
}));

// Run the actual capture worker in-thread with fake native image, file and reader calls.
const native = vi.hoisted(() => ({
  reader: {
    open: vi.fn((): object => { throw new Error("must not acquire a camera frame"); }),
    close: vi.fn(),
    latestSeq: vi.fn(() => 0n),
    readSeqInto: vi.fn((_handle: object, dest: Uint8Array, seq: bigint) => {
      dest.set([21, 22, 23, 255]);
      return { seq, width: 1, height: 1 };
    }),
  },
  save: vi.fn(async (_image: unknown, _path: string) => true),
  writeFile: vi.fn(async (_path: string, _data: string) => {}),
  cvtColor: vi.fn((image: unknown, _code: string) => image),
  convertType: vi.fn((image: unknown, _depth: string) => image),
}));

vi.mock("node:fs", () => ({ mkdirSync: () => {} }));
vi.mock("node:fs/promises", async (original) => ({ ...(await original()), writeFile: native.writeFile }));
vi.mock("node:worker_threads", () => ({
  isMainThread: true,
  parentPort: null,
  workerData: null,
  Worker: class {
    private handler?: (message: unknown) => void;
    private receive?: (message: unknown) => void;
    private readonly ready: Promise<void>;
    constructor() {
      const port = {
        on: (_name: string, callback: (message: unknown) => void) => { this.receive = callback; },
        postMessage: (message: unknown) => queueMicrotask(() => this.handler?.(message)),
      };
      this.ready = import("@orchestrator/capture-worker").then(({ runCaptureWorker }) =>
        runCaptureWorker(port, { vision: native as never, reader: native.reader as never }));
    }
    postMessage(message: unknown) {
      const copy = structuredClone(message);
      void this.ready.then(() => this.receive?.(copy));
    }
    on(name: string, handler: (message: unknown) => void) { if (name === "message") this.handler = handler; }
    async terminate() { return 0; }
  },
}));

function displayed(): PreviewCaptureFrames {
  return Object.fromEntries(["left", "center", "right"].map((name, i) => [name, {
    data: new Uint8Array([i + 1, 20, 30, 255, 40, 50, 60, 255]).buffer,
    shape: [1, 2], channels: 4,
    source: { kind: "pipe", id: `display/${name}` },
    meta: { seq: i + 7, deviceTimestamp: 123n },
    shm: { seg: name, gen: 3, seq: 77n },
  }])) as PreviewCaptureFrames;
}

beforeEach(() => vi.clearAllMocks());

describe("displayed-preview capture", () => {
  it("copies bytes, dimensions and provenance before asynchronous work or buffer reuse", async () => {
    const frames = displayed();
    const scope = effectScope();
    const session = { call: vi.fn() };
    let staged: ReturnType<typeof snapshotPreviewCapture> | undefined;
    let release!: () => void;
    const stage = vi.fn((capture: ReturnType<typeof snapshotPreviewCapture>) => {
      staged = capture;
      return new Promise<void>((resolve) => { release = resolve; });
    });
    const cap = scope.run(() => new Capture(session as never, "mirror-link", { source: () => frames, stage }))!;
    const done = cap.capture();
    new Uint8Array(frames.left!.data!).fill(0);
    frames.left!.shape[1] = 100;
    frames.left!.meta!.seq = 99;
    expect([...new Uint8Array(staged!.frames.left.data)]).toEqual([1, 20, 30, 255, 40, 50, 60, 255]);
    expect(staged!.frames.left.shape).toEqual([1, 2]);
    expect(staged!.frames.left.meta).toMatchObject({ dtype: "U8", pixelFormat: "RGBA8", frame: { seq: 7, deviceTimestamp: "123" }, shm: { seq: "77" } });
    expect(session.call).not.toHaveBeenCalled();
    release();
    await done;
    scope.stop();
  });

  it("refuses missing or incomplete views without staging anything", () => {
    expect(() => snapshotPreviewCapture({ ...displayed(), center: null })).toThrow("Preview not ready (center)");
    const frames = displayed();
    frames.right!.data = new ArrayBuffer(1);
    expect(() => snapshotPreviewCapture(frames)).toThrow("Preview not ready (right)");
  });

  it("holds the displayed pixels through preview/save/discard without raw streams or camera snapshots", async () => {
    const acquire = vi.fn(() => { throw new Error("must not acquire streams"); });
    const snapshot = vi.fn(() => { throw new Error("must not snapshot current mirror pose"); });
    const telemetry = vi.fn();
    let node!: ReturnType<typeof createCaptureNode>;
    const helper = createCaptureHelper({
      connectors: () => fakeConnectors().connectors, id: "capture/preview-test", broker: {} as never, rawPipes: {} as never,
      graphInputs: { left: "L", center: "C", right: "R" },
      snapshot, recordingActive: () => true, telemetry,
      createNode: (options) => (node = createCaptureNode({ ...options, acquireStreams: acquire })),
    });
    helper.build();
    try {
      const source = displayed();
      const shot = snapshotPreviewCapture(source);
      const stage = helper.stagePreviewCapture(shot);
      new Uint8Array(source.left!.data!).fill(0);
      await stage;
      expect(telemetry).toHaveBeenCalledWith({ captureBusy: false });
      expect(telemetry).toHaveBeenCalledWith({ capture_meta: expect.objectContaining({ left: shot.frames.left.meta }) });
      const preview = await helper.getPreview("left");
      expect(preview?.shape).toEqual([1, 2]);
      expect([...new Uint8Array(preview!.data!)]).toEqual([1, 20, 30, 255, 40, 50, 60, 255]);
      const invalid = snapshotPreviewCapture(displayed());
      invalid.frames.right.data = new ArrayBuffer(1);
      await expect(helper.stagePreviewCapture(invalid)).rejects.toThrow("Preview not ready (right)");
      expect(helper.capturing).toBe(false);
      expect((await helper.getPreview("left"))?.data).toEqual(preview!.data);
      native.save.mockResolvedValueOnce(false);
      await expect(helper.save("/capture", "png")).rejects.toThrow("Could not write capture image: /capture/left.png");
      expect((await helper.getPreview("left"))?.data).toEqual(preview!.data);
      native.save.mockClear();
      await helper.save("/capture", "png");
      expect(native.save).toHaveBeenCalledTimes(3);
      expect(native.cvtColor).toHaveBeenCalledWith(expect.any(Uint8Array), "RGBA2BGR");
      const savedImage = native.save.mock.calls[0]![0] as Uint8Array;
      expect([...savedImage]).toEqual([1, 20, 30, 255, 40, 50, 60, 255]);
      expect(native.writeFile).toHaveBeenCalledWith("/capture/left.json", expect.stringContaining('"deviceTimestamp": "123"'));
      expect(await helper.getPreview("left")).toBeNull();
      await helper.stagePreviewCapture(snapshotPreviewCapture(displayed()));
      await helper.discard();
      expect(await helper.getPreview("right")).toBeNull();
      expect(acquire).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      expect(native.reader.open).not.toHaveBeenCalled();
      await helper.stop();
      await expect(node.stagePreview(shot)).rejects.toThrow("stopped");
    } finally { await helper.stop(); }
  });

  it("waits for every outstanding write before reporting a save failure", async () => {
    const node = createCaptureNode({
      connectors: () => fakeConnectors().connectors, id: "capture/save-drain-test", graphInputs: { single: "unused" },
      acquireStreams: () => { throw new Error("must not acquire"); },
    });
    let finishWrite!: () => void;
    try {
      await node.stagePreview(snapshotPreviewCapture(displayed()));
      native.save.mockRejectedValueOnce(new Error("disk full"));
      native.save.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishWrite = () => resolve(true); }));
      let settled = false;
      const saving = node.save("/save-drain", "png");
      const outcome = saving.catch((error: Error) => { settled = true; return error; });
      await vi.waitFor(() => expect(native.save).toHaveBeenCalledTimes(3));
      expect(settled).toBe(false);
      finishWrite();
      expect(await outcome).toMatchObject({ message: "disk full" });
      expect(await node.getPreview("left")).not.toBeNull();
    } finally { await node.stop(); }
  });

  it("a previous save completion preserves a newer staged preview and its manifest", async () => {
    const telemetry = vi.fn();
    let finishSidecars!: () => void;
    const oldAttachment = {
      manifest: { "checker-L": { count: 1 } },
      save: vi.fn(() => new Promise<void>(resolve => { finishSidecars = resolve; })),
      release: vi.fn(),
    };
    const newAttachment = { manifest: { "checker-R": { count: 1 } }, save: vi.fn(async () => {}), release: vi.fn() };
    const attachments = vi.fn().mockResolvedValueOnce(oldAttachment).mockResolvedValueOnce(newAttachment);
    const helper = createCaptureHelper({
      connectors: () => fakeConnectors().connectors, id: "capture/concurrent-preview-test", broker: {} as never, rawPipes: {} as never,
      graphInputs: { left: "L", center: "C", right: "R" },
      snapshot: () => { throw new Error("must not request a frame"); },
      recordingActive: () => false, telemetry, attachments,
    });
    helper.build();
    try {
      await helper.stagePreviewCapture(snapshotPreviewCapture(displayed()));
      const saving = helper.save("/old-capture", "png");
      await vi.waitFor(() => expect(finishSidecars).toBeTypeOf("function"));
      const nextFrames = displayed();
      new Uint8Array(nextFrames.left!.data!)[0] = 99;
      nextFrames.left!.meta!.seq = 101;
      const next = snapshotPreviewCapture(nextFrames);
      const stage = helper.stagePreviewCapture(next);
      await vi.waitFor(() => expect(attachments).toHaveBeenCalledTimes(2));
      expect(new Uint8Array((await helper.getPreview("left"))!.data!)[0]).toBe(1);
      expect(native.save).not.toHaveBeenCalled();
      finishSidecars();
      await saving;
      await stage;
      expect(oldAttachment.save).toHaveBeenCalledWith("/old-capture");
      expect(oldAttachment.release).toHaveBeenCalledOnce();
      expect(newAttachment.release).not.toHaveBeenCalled();
      const oldLeft = native.save.mock.calls.find(([, path]) => path === "/old-capture/left.png")![0];
      expect(oldLeft[0]).toBe(1);
      expect(new Uint8Array((await helper.getPreview("left"))!.data!)[0]).toBe(99);
      expect(telemetry.mock.calls.filter(([patch]) => "capture_meta" in patch).at(-1)![0])
        .toEqual({ capture_meta: { ...Object.fromEntries(Object.entries(next.frames).map(([name, frame]) => [name, frame.meta])), ...newAttachment.manifest } });
      expect(native.reader.open).not.toHaveBeenCalled();
      await helper.save("/new-capture", "png");
      expect(newAttachment.save).toHaveBeenCalledWith("/new-capture");
      expect(await helper.getPreview("left")).toBeNull();
    } finally { finishSidecars?.(); await helper.stop(); }
  });

  it("commits an indexed raw delta against the current raster after save", async () => {
    for (let shot = 0; shot < 3; shot++) native.reader.open.mockReturnValueOnce({});
    const node = createCaptureNode({
      connectors: () => fakeConnectors().connectors, id: "capture/indexed-transaction", graphInputs: { single: "synthetic" },
      acquireStreams: () => ({
        streams: { single: {
          shmName: "synthetic", maxBytes: 4, channels: 4, bytesPerElement: 1, significantBits: 8, pixelFormat: "RGBA8",
        } },
        release: () => {},
      }),
    });
    const shot = (index: number) => ({
      reset: index === 0, indexed: true, stackCount: 1,
      stacks: [{ stream: "single", resource: "sensor", meta: { index } }],
    });
    try {
      await node.capture(shot(0), true);
      expect((await node.publishPending()).sensor).toEqual([{ index: 0 }]);
      await node.capture(shot(1), true);
      expect((await node.publishPending()).sensor).toEqual([{ index: 0 }, { index: 1 }]);

      await node.capture(shot(2), true);
      await node.save("/first-raster", "png");
      expect(native.save.mock.calls.map(([, path]) => path)).toEqual([
        "/first-raster/sensor/00.png", "/first-raster/sensor/01.png",
      ]);
      expect((await node.publishPending()).sensor).toEqual([{ index: 2 }]);
      expect(await node.getPreview("sensor", 1)).toBeNull();
    } finally { await node.stop(); }
  });
});
