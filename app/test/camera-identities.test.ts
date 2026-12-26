// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What the connected cameras are is read from each once after it is plugged in, and kept in MAIN's memory.

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const rig = vi.hoisted(() => ({ devices: {} as Record<string, string>, opens: [] as string[], held: new Set<string>(), listed: {} as Record<string, string>, told: [] as unknown[], why: "" }));

const BUSY = "[Aravis] arv_camera_new: Failed to claim USB control interface to 'V-M-A-0': LIBUSB_ERROR_BUSY";

vi.mock("core/Aravis", () => ({
  Camera: {
    devices: async () => Object.entries(rig.devices).map(([id, serial]) => ({ id, serial: rig.listed[id] ?? serial })),
    open: async (id: string) => {
      rig.opens.push(id);
      if (rig.held.has(id)) throw new Error(rig.why);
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
  Object.assign(rig, { devices: { "id-1": "A", "id-2": "B" }, opens: [], listed: {}, told: [], why: BUSY });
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

it("reads the hexadecimal serial FLIR lists as the decimal one its cameras report, and nobody else's", async () => {
  rig.devices = { "FLIR-1E100150CA19-0150CA19": "22071833", "FLIR-1E10016EE1F4-016EE1F4": "24044021", "Other-1E100170954B-0170954B": "24155467" };
  rig.listed = Object.fromEntries(Object.keys(rig.devices).map((id) => [id, id.split("-")[2]!]));
  rig.held.add("FLIR-1E100150CA19-0150CA19");
  await serials();
  expect(lib.unidentifiedCameras()).toEqual(["Camera 22071833 did not open: in use by another program"]);
  rig.held.clear();
  await serials();
  expect(lib.serialCheck).toEqual({ opened: 3, differed: 2 });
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

it("names a camera held before it could say what it is by the serial the bus lists, after the same tries", async () => {
  rig.held.add("id-2");
  await serials();
  expect(lib.unidentifiedCameras()).toEqual(["Camera B did not open: in use by another program"]);
  rig.opens = [];
  await serials();
  expect(rig.opens).toEqual(["id-2"]);
});

it("names no other program for a camera our own probe still asks what it is", async () => {
  rig.held.add("id-2");
  setTimeout(() => rig.held.clear(), 700);
  expect(await serials()).toEqual(["A", "B"]);
  expect(lib.unidentifiedCameras()).toEqual([]);
});

it("shows the reason itself where the device is not held", async () => {
  await serials();
  rig.held.add("id-1");
  rig.why = BUSY.replace("BUSY", "NO_DEVICE");
  await expect(lib.acquire("A")).rejects.toThrow(`Camera A did not open: ${rig.why}`);
});

it("gives up a camera it is trying to open when the app drains or quits", async () => {
  await serials();
  rig.held.add("id-1");
  for (const cancel of [lib.cancelOpens, lib.stopOpening]) {
    const from = performance.now();
    const trying = lib.acquire("A").catch(() => null);
    setTimeout(cancel, 100);
    expect(await trying).toBeNull();
    expect(performance.now() - from).toBeLessThan(400);
    rig.held.clear();
    rig.opens = [];
    expect(await lib.acquire("A").catch(() => null)).toBeNull();
    expect(rig.opens, "no new try either").toEqual([]);
    rig.held.add("id-1");
    lib.allowOpens();
  }
});
