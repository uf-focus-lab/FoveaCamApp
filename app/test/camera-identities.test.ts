// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What the connected cameras are is read from each once, then remembered by device id.

import { beforeEach, expect, it, vi } from "vitest";

const rig = vi.hoisted(() => ({ devices: {} as Record<string, string>, opens: [] as string[], held: new Set<string>(), store: {} as object }));

vi.mock("core/Aravis", () => ({
  Camera: {
    devices: async () => Object.keys(rig.devices),
    open: async (id: string) => {
      rig.opens.push(id);
      if (rig.held.has(id)) throw new Error("claimed");
      return { serial: rig.devices[id], vendor: "V", model: "M", release() {}, clearTriggers() {}, getFeature: (name: string) => { throw new Error(`[${name}] Not found`); }, getFeatureInt: () => 16 };
    },
  },
}));
vi.mock("@orchestrator/store-hub", () => ({
  read: async (path: string[], fallback: unknown) => (path[0] === "camera-identities" ? rig.store : fallback),
  write: async (_path: string[], value: object) => void (rig.store = value),
}));

import { listCameraInfo } from "@orchestrator/camera";
import { acquire } from "@orchestrator/registry";

const serials = async () => (await listCameraInfo()).map((c) => c.serial);

beforeEach(() => {
  rig.devices = { "id-1": "A", "id-2": "B" };
  rig.opens = [];
  rig.held.clear();
  rig.store = {};
});

it("opens a camera to learn what it is, and never again", async () => {
  expect(await Promise.all([serials(), serials()])).toEqual([["A", "B"], ["A", "B"]]);
  expect(rig.opens).toEqual(["id-1", "id-2"]);
  expect(await serials()).toEqual(["A", "B"]);
  rig.devices["id-3"] = "C";
  expect(await serials()).toEqual(["A", "B", "C"]);
  expect(rig.opens).toEqual(["id-1", "id-2", "id-3"]);
});

it("leaves a new camera another process holds out until it opens", async () => {
  rig.held.add("id-2");
  expect(await serials()).toEqual(["A"]);
  rig.held.clear();
  expect(await serials()).toEqual(["A", "B"]);
});

it("opens the one camera wanted, and asks again one that is not what was remembered", async () => {
  await serials();
  rig.opens = [];
  const lease = await acquire("A");
  expect([lease?.camera.serial, rig.opens]).toEqual(["A", ["id-1"]]);
  lease!.release();
  rig.devices["id-1"] = "Z";
  await vi.waitFor(async () => expect(await acquire("A")).toBeNull());
  expect(await serials()).toEqual(["Z", "B"]);
});
