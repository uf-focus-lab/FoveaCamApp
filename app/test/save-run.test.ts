// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { createSaveRun } from "@lib/save-run";
import { useSaveFields } from "@lib/save-path";
import Capture from "@src/capture";
import Recording from "@src/record";

vi.mock("@lib/config.js", () => ({ useAppConfig: async () => ({ default_save_dir: "/configured" }) }));
afterEach(() => vi.unstubAllGlobals());

function setup() {
  const resolve = vi.fn((folder: string, base?: string) => `${base}/${folder}`);
  const run = createSaveRun("mirror-link", resolve, new Date(2026, 11, 13, 14, 15, 16));
  const bridge = {
    ...run,
    pathExists: vi.fn(async (_path: string) => false),
    resolvePath: async (...parts: string[]) => parts.join("/"),
  };
  vi.stubGlobal("window", { foveaBridge: bridge });
  const session = {
    call: vi.fn().mockResolvedValue(true),
    telemetry: { recording_active: false, recordingStreams: {} },
  };
  return { run, bridge, session, resolve };
}

describe("sub-app save run", () => {
  it("shares edits in both directions across reopened previews, recordings and shortcuts", async () => {
    const { session, resolve } = setup();
    const scope = effectScope();
    const recording = scope.run(() => new Recording(session as never, "mirror-link"))!;
    const quick = scope.run(() => new Capture(session as never, "mirror-link"))!;
    // Each preview has a separate renderer with its own current_capture singleton.
    vi.resetModules();
    const { default: Preview } = await import("@src/capture");
    const first = effectScope();
    const second = effectScope();
    try {
      await recording.startInRun();
      expect(session.call).toHaveBeenCalledWith("startRecording", {
        path: "/configured/20261213-141516.mirror-link/0001",
      });
      await recording.stop();
      const preview = first.run(() => new Preview(session as never, "mirror-link"))!;
      await preview.ready;
      expect(preview.current_path).toBe(recording.current_path);
      expect(preview.sequence).toBe("0001");
      const recordFields = useSaveFields(recording);
      await preview.saveAs("/custom/run-A", "0007", "png");
      expect(session.call).toHaveBeenCalledWith("saveCapture", { path: "/custom/run-A/0007", format: "png" });
      first.stop();
      expect(recordFields.save_path.value).toBe("/custom/run-A");
      expect(recordFields.sequence.value).toBe("0002");
      await recording.startInRun();
      expect(session.call).toHaveBeenLastCalledWith("startRecording", { path: "/custom/run-A/0002" });
      await recording.stop();
      const reopened = second.run(() => new Preview(session as never, "mirror-link"))!;
      await reopened.ready;
      const captureFields = useSaveFields(reopened);
      expect(captureFields.save_path.value).toBe("/custom/run-A");
      expect(captureFields.sequence.value).toBe("0008");
      await recording.startInRun("/custom/run-B", "0009");
      await recording.stop();
      expect(captureFields.save_path.value).toBe("/custom/run-B");
      await quick.quickSave();
      expect(session.call).toHaveBeenLastCalledWith("quickCapture", { path: "/custom/run-B/0008", preview: undefined });
      expect(captureFields.sequence.value).toBe("0009");
      expect(recording.sequence).toBe("0010");
      expect(resolve).toHaveBeenCalledOnce();
      expect(preview.current_path).toBe("/custom/run-A"); // closed renderer unsubscribed
    } finally {
      first.stop();
      second.stop();
      scope.stop();
    }
  });

  it("keeps drafts and unsuccessful writes local, including recording refusals", async () => {
    const { session, run } = setup();
    const scope = effectScope();
    try {
      const recording = scope.run(() => new Recording(session as never, "mirror-link"))!;
      const capture = scope.run(() => new Capture(session as never, "mirror-link"))!;
      await Promise.all([recording.ready, capture.ready]);
      const before = await run.readSaveRun();
      const draft = useSaveFields(recording);
      draft.save_path.value = "/draft";
      expect(capture.current_path).toBe(before.directory);
      session.call.mockResolvedValueOnce(false);
      expect(await recording.startInRun("/refused", "0050")).toBe(false);
      session.call.mockRejectedValueOnce(new Error("save failed"));
      await expect(capture.saveAs("/failed", "0020", "png")).rejects.toThrow("save failed");
      expect(await run.readSaveRun()).toEqual(before);
      await capture.saveAs("/saved", "sample-42", "png");
      expect(recording.current_path).toBe("/saved");
      expect(capture.sequence).toBe("0001");
      expect(draft.save_path.value).toBe("/draft");
      const fresh = createSaveRun("mirror-link", folder => folder, new Date(2026, 11, 13, 14, 16, 0));
      expect(await fresh.readSaveRun()).toMatchObject({
        directory: "20261213-141600.mirror-link", capture: 1, recording: 1,
      });
    } finally { scope.stop(); }
  });

  it("prevents recording over an existing file in the folder selected by Capture", async () => {
    const { session, bridge } = setup();
    const scope = effectScope();
    try {
      const recording = scope.run(() => new Recording(session as never, "mirror-link"))!;
      const capture = scope.run(() => new Capture(session as never, "mirror-link"))!;
      await capture.saveAs("/existing", "0001", "png");
      bridge.pathExists.mockResolvedValueOnce(true);
      session.call.mockClear();
      expect(await recording.startInRun()).toBe(false);
      expect(bridge.pathExists).toHaveBeenLastCalledWith("/existing/0001.fcap");
      expect(session.call).not.toHaveBeenCalled();
      expect(recording.sequence).toBe("0001");
    } finally { scope.stop(); }
  });

  it("keeps a newer edit when an older save completes after the edit", async () => {
    const { session } = setup();
    const scope = effectScope();
    try {
      const recording = scope.run(() => new Recording(session as never, "mirror-link"))!;
      const capture = scope.run(() => new Capture(session as never, "mirror-link"))!;
      let finish!: () => void;
      session.call.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      const pending = capture.quickSave();
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      await recording.startInRun("/new", "0003");
      finish();
      await pending;
      expect(recording.current_path).toBe("/new");
      expect(capture.current_path).toBe("/new");
      expect(capture.sequence).toBe("0002");
      expect(recording.sequence).toBe("0004");
    } finally { scope.stop(); }
  });
});
