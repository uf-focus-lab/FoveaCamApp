// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What a camera app holds ends in order: the shot, its node, the recording, then the cameras.

import { beforeEach, expect, it, vi } from "vitest";
import { openScope } from "@orchestrator/resource-session";
import { captureAndRecord, openTriple } from "@orchestrator/triple-app";

const ctl = vi.hoisted(() => ({
  log: [] as string[],
  shot: Promise.resolve(),
  acquire: null as null | (() => Promise<unknown>),
}));
vi.mock("@orchestrator/calibration", () => ({ acquireTriple: () => ctl.acquire!() }));
vi.mock("@orchestrator/graph", () => ({ drawGraph: () => () => {} }));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, start: async () => true, stop: async () => { ctl.log.push("recording stopped"); } }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({
    capturing: false,
    get activeCapture() { return ctl.shot; },
    build: () => { ctl.log.push("capture built"); },
    stop: async () => { ctl.log.push("capture stopped"); },
    captureShot: async () => {},
  }),
  rawTripleShot: () => null,
}));

const lease = (role: string) => ({ camera: { serial: role }, release: () => { ctl.log.push(`${role} released`); } });
const triple = () => ({ leases: { L: lease("L"), C: lease("C"), R: lease("R") }, undistort: null });
const session = { name: "app", setState: vi.fn(), telemetry: vi.fn(), connectors: {}, followState: () => () => {} };

beforeEach(() => {
  ctl.log.length = 0;
  session.setState.mockClear();
  ctl.shot = Promise.resolve();
  ctl.acquire = async () => triple();
});

it("waits for the shot under way, then stops capture and recording before the cameras go", async () => {
  const scope = openScope("app"), media = captureAndRecord("app", session as never);
  const shot = Promise.withResolvers<void>();
  ctl.shot = shot.promise;
  media.attach(scope, (await openTriple(scope, session as never))!);
  await media.commands.captureShot({});
  const drained = scope.drain();
  await new Promise(resolve => setTimeout(resolve));
  expect(ctl.log).toEqual(["capture built"]);
  await expect(media.commands.captureShot({})).rejects.toMatchObject({ code: "not_ready" });
  shot.resolve();
  await drained;
  expect(ctl.log).toEqual(["capture built", "capture stopped", "recording stopped", "L released", "C released", "R released"]);
});

it("cameras that arrive after the app closed are released at once", async () => {
  const scope = openScope("app"), late = Promise.withResolvers<unknown>();
  ctl.acquire = () => late.promise;
  const opening = openTriple(scope, session as never);
  scope.cancel();
  late.resolve(triple());
  expect(await opening).toBeNull();
  expect(ctl.log).toEqual(["L released", "C released", "R released"]);
  expect(session.setState).not.toHaveBeenCalledWith("serials", expect.objectContaining({ L: "L" }));
});
