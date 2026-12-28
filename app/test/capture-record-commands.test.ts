// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Capture and recording exclude each other, and what they answer without cameras.

import { expect, it, vi } from "vitest";
import type { CaptureHelper } from "@orchestrator/capture-helper";
import { captureRecordBusy, captureRecordCommands } from "@orchestrator/triple-app";

const recording = (active = false) => ({ active, start: vi.fn(async () => true), stop: vi.fn(async () => {}) });
const helper = (capturing: boolean) => ({ capturing, captureShot: vi.fn(async () => {}) }) as unknown as CaptureHelper;

it("starts no recording while a shot holds the raw pipes", async () => {
  const recorder = recording();
  expect(await captureRecordCommands(() => helper(true), recorder).startRecording({ path: "/x" })).toBe(false);
  expect(recorder.start).not.toHaveBeenCalled();
  expect(await captureRecordCommands(() => helper(false), recorder).startRecording({ path: "/x" })).toBe(true);
  expect(recorder.start).toHaveBeenCalledWith("/x");
});

it("without cameras refuses a capture and has nothing to preview, save or discard", async () => {
  const commands = captureRecordCommands(() => null, recording());
  await expect(commands.quickCapture({ path: "/x" })).rejects.toMatchObject({ code: "not_ready" });
  await expect(commands.captureShot({})).rejects.toMatchObject({ code: "not_ready" });
  expect(await commands.getCapturePreview({ resource: "left" })).toBeNull();
  await commands.saveCapture({ path: "/x", format: "tiff" });
  await commands.discardCapture();
});

it("holds the drain for a shot or a recording", () => {
  expect(captureRecordBusy(null, recording())).toBeNull();
  expect(captureRecordBusy(helper(false), recording())).toBeNull();
  expect(captureRecordBusy(helper(true), recording(true))).toBe("capture in progress");
  expect(captureRecordBusy(null, recording(true))).toBe("recording in progress");
});
