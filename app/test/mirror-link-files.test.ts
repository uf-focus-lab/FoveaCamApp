// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What MirrorLink's recordings follow, which frozen frame is saved, and what closing waits for.

import { beforeEach, expect, it, vi } from "vitest";

const rig = vi.hoisted(() => ({ calls: [] as string[], recording: null as any, capture: null as any, helper: {} as any }));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: (deps: object) => {
    rig.recording = deps;
    return { active: false, node: null, stop: async () => void rig.calls.push("stop recording") };
  },
}));
vi.mock("@orchestrator/capture-helper", () => ({ createCaptureHelper: (deps: object) => (rig.capture = deps, rig.helper) }));
vi.mock("@orchestrator/triple-app", () => ({ captureRecordCommands: () => ({}), captureRecordBusy: () => null }));
vi.mock("@orchestrator/save-directory", () => ({ connectorSaveDirectory: () => async () => "/saves/0001" }));
vi.mock("@orchestrator/accessories", () => ({ captureAccessories: async () => null }));
vi.mock("@orchestrator/main-link", () => ({ postToMain() {} }));
vi.mock("@modules/mirror-link/graph", () => ({ widePipe: () => "wide" }));
import { createFiles, type FilesDeps } from "@modules/mirror-link/files";

function make() {
  const is = { allowed: true }, telemetry: any = {}, closing: (() => unknown)[] = [];
  let ids = 0;
  const source = (what: string) => (tell: (value: string) => void) => {
    tell(what);
    return () => void rig.calls.push(`unfollow ${what}`);
  };
  const files = createFiles({
    s: { connectors: {}, telemetry: (patch: object) => void Object.assign(telemetry, patch), followState: source("state") },
    triple: () => ({ leases: { L: { camera: "l" }, C: { camera: "c" }, R: { camera: "r" } } }),
    scan: { get allowed() { return is.allowed; }, followInForce: source("in force") },
    idle: { follow: source("idle") },
    decoders: { decoderKind: (side: string) => side === "R" ? "checker" : null, inspections: {}, inspectionIds: { L: null, R: null } },
    checkerCollections: {
      collect: async (sources: unknown[]) => sources,
      cancelActive: async () => void rig.calls.push("cancel checker sets"),
    },
    context: { freezeInspection: () => ({ id: ++ids }), checkerCollectionSource: (side: string) => side === "R" ? { side } : null, captureSnapshot() {} },
  } as unknown as FilesDeps);
  return {
    files, is, telemetry,
    attach: () => files.attach({ defer: (fn: () => unknown) => void closing.push(fn) } as any, {} as any),
    async close() { for (const fn of closing.reverse()) await fn(); },
  };
}

beforeEach(() => {
  rig.calls.length = 0;
  rig.helper = { build() {}, saving: false, activeCapture: null, saveShot: async (path: string) => ({ path }), stop: async () => void rig.calls.push("stop capture") };
});

it("a recording follows the settings, what each eye flies and how it stands idle, and lets go of all", () => {
  make();
  const told: string[] = [];
  const end = rig.recording.settings((what: string) => told.push(what));
  expect([rig.recording.id, told, rig.calls]).toEqual(["recorder/mirror-link", ["state", "in force", "idle"], []]);
  end();
  expect(rig.calls).toEqual(["unfollow state", "unfollow in force", "unfollow idle"]);
  expect(rig.recording.streams()).toEqual({ "left-fovea": "l", center: "c", "right-fovea": "r" });
});

it("a capture is 16-bit while either eye reads checkers, and collects the armed eyes alone", async () => {
  const { attach } = make();
  attach();
  expect(rig.capture.png16()).toBe(true);
  expect(await rig.capture.attachments()).toEqual([{ side: "R" }]);
});

it("closing waits for the capture under way, and stops it even when it fails", async () => {
  const { files, attach, close } = make();
  await expect(files.shoot({})).rejects.toThrow("Capture not ready");
  attach();
  expect(await files.shoot({})).toEqual({ path: "/saves/0001" });
  let fail!: (error: Error) => void;
  rig.helper.activeCapture = new Promise((_, reject) => { fail = reject; });
  const closed = close().catch(error => rig.calls.push(error.message));
  await expect(files.shoot({})).rejects.toThrow("Capture not ready");
  expect(rig.calls).toEqual([]);
  fail(new Error("lost"));
  await closed;
  expect(rig.calls).toEqual(["stop capture", "cancel checker sets", "lost"]);
});

it("closing stops the recording last", async () => {
  const { attach, close } = make();
  attach();
  await close();
  expect(rig.calls).toEqual(["stop capture", "cancel checker sets", "stop recording"]);
});

it("freezes the eyes asked for, gives back only the newest, and nothing once thawed or closed", async () => {
  const { files, is, telemetry } = make(), { commands } = files;
  const request = {} as any;
  expect(await commands.inspectDecoder({ requests: { L: request, R: request } })).toEqual({ L: 1, R: 2 });
  expect(await commands.inspectDecoder({ requests: { L: request } })).toEqual({ L: 3 });
  expect(telemetry.decoder_inspection).toEqual({ L: 3, R: 2 });
  expect(await commands.getDecoderInspection({ side: "L", id: 1 })).toBeNull();
  expect(await commands.getDecoderInspection({ side: "L", id: 3 })).toEqual({ id: 3 });
  await expect(commands.saveDecoderInspection({ side: "L", id: 1, path: "/a.png" })).rejects.toThrow("changed while");
  files.thaw();
  expect(telemetry.decoder_inspection).toEqual({ L: null, R: null });
  expect(await commands.getDecoderInspection({ side: "L", id: 3 })).toBeNull();
  is.allowed = false;
  expect(await commands.inspectDecoder({ requests: { L: request } })).toEqual({});
});
