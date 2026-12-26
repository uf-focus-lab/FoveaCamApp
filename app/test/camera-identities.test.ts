// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What the connected cameras are is read from each once after it is plugged in, and kept in MAIN's memory.

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const rig = vi.hoisted(() => ({ devices: {} as Record<string, string>, opens: [] as string[], held: new Set<string>(), listed: {} as Record<string, string>, told: [] as unknown[] }));

vi.mock("core/Aravis", () => ({
  Camera: {
    devices: async () => Object.entries(rig.devices).map(([id, serial]) => ({ id, serial: rig.listed[id] ?? serial })),
    open: async (id: string) => {
      rig.opens.push(id);
      if (rig.held.has(id)) throw new Error("claimed");
      return { serial: rig.devices[id], vendor: "V", model: "M", release() {}, clearTriggers() {}, getFeature: (name: string) => { throw new Error(`[${name}] Not found`); }, getFeatureInt: () => 16 };
    },
  },
}));
vi.mock("@orchestrator/store-hub", () => ({
  read: async (_path: string[], fallback: unknown) => fallback,
}));

type Module = typeof import("@orchestrator/camera") & typeof import("@orchestrator/registry");
let lib: Module;
/** A new process, given what MAIN remembers. */
async function start(identities: object = {}): Promise<void> {
  vi.resetModules();
  vi.stubEnv("FOVEA_CAMERA_IDENTITIES", JSON.stringify(identities));
  lib = { ...(await import("@orchestrator/camera")), ...(await import("@orchestrator/registry")) };
}
const serials = async () => (await lib.listCameraInfo()).map((c) => c.serial);
const told = () => (rig.told.at(-1) as { identities: object }).identities;

beforeEach(async () => {
  Object.assign(rig, { devices: { "id-1": "A", "id-2": "B" }, opens: [], listed: {}, told: [] });
  rig.held.clear();
  (process as unknown as { parentPort: object }).parentPort = { postMessage: (message: unknown) => rig.told.push(message) };
  await start();
});
afterEach(() => {
  delete (process as unknown as { parentPort?: object }).parentPort;
  vi.unstubAllEnvs();
});

it("opens a camera to learn what it is, and the next process does not", async () => {
  expect(await Promise.all([serials(), serials()])).toEqual([["A", "B"], ["A", "B"]]);
  expect(rig.opens).toEqual(["id-1", "id-2"]);
  await start(told());
  expect(await serials()).toEqual(["A", "B"]);
  rig.devices["id-3"] = "C";
  expect(await serials()).toEqual(["A", "B", "C"]);
  expect(rig.opens).toEqual(["id-1", "id-2", "id-3"]);
});

it("asks a camera again after it was unplugged", async () => {
  await serials();
  delete rig.devices["id-1"];
  expect(await serials()).toEqual(["B"]);
  expect(told()).toEqual({ "id-2": { serial: "B", vendor: "V", model: "M" } });
  rig.devices["id-1"] = "Z";
  expect(await serials()).toEqual(["B", "Z"]);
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
  const lease = await lib.acquire("A");
  expect([lease?.camera.serial, rig.opens]).toEqual(["A", ["id-1"]]);
  lease!.release();
  rig.devices["id-1"] = "Z";
  await vi.waitFor(async () => expect(await lib.acquire("A")).toBeNull());
  expect(await serials()).toEqual(["Z", "B"]);
});

it("counts the cameras that report another serial than the bus lists", async () => {
  rig.listed["id-2"] = "0000000B";
  await serials();
  expect(lib.serialCheck).toEqual({ opened: 2, differed: 1 });
});

it("names a camera another program holds within about 3 s, and opens the others at once", async () => {
  await serials();
  rig.held.add("id-1");
  const from = performance.now();
  let first = Infinity;
  const other = lib.acquire("B").then((lease) => (first = performance.now() - from, lease));
  expect((await other)?.camera.serial).toBe("B");
  expect(first).toBeLessThan(500);
  const leases = await lib.acquireMany(["A", "B"]);
  expect([...leases.keys()]).toEqual(["B"]);
  expect(lib.openRefusal("A")).toBe("Camera A did not open: in use by another program");
  expect(performance.now() - from).toBeLessThan(4500);
});

it("names a camera held before it could say what it is by the serial the bus lists", async () => {
  rig.held.add("id-2");
  await serials();
  expect(lib.unidentifiedCameras()).toEqual(["Camera B did not open: in use by another program"]);
  expect(lib.unidentifiedCameras(3000)).toEqual([]);
});
