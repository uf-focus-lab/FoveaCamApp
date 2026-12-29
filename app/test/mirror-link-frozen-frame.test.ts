// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A frozen frame is saved with what it says of the scan; one that cannot be drawn leaves no file.

import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@orchestrator/frame-png", () => ({
  writeFramePng: async (path: string, _pixels: object, _width: number, _height: number, channels: number, bits: number) => {
    await writeFile(path, `${bits} bit`);
    if (!channels) throw new Error("Invalid frame layout");
    return { source_bit_depth: 8, png_bit_depth: bits, sample_scale: 257 };
  },
}));
import { saveFrozenFrame, type FrozenFrame } from "@modules/mirror-link/frozen-frame";

let folder: string;
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), "frozen-frame-")); });
afterEach(() => rm(folder, { recursive: true, force: true }));

const frozen = (kind: "checker" | "pixels", accessories: Promise<object | null> = Promise.resolve(null)) => ({
  frame: {
    id: 1, kind, channels: 4, pixels: Uint8Array.of(1, 2, 3, 255), source: { width: 1, height: 1, seqExact: "9007199254741097" },
    cells: [{ row: 1, column: 2 }], selectedCell: { row: 1, column: 2 }, scan: null, metadata: {},
  },
  accessories,
}) as unknown as FrozenFrame;
const json = async (name: string) => JSON.parse(await readFile(join(folder, name), "utf8"));

it("writes the picture and its description side by side, checkers in 16 bit", async () => {
  expect(await saveFrozenFrame("L", frozen("checker", Promise.resolve({ document: { peers: {} } })), join(folder, "a"))).toBe(join(folder, "a.png"));
  await saveFrozenFrame("R", frozen("pixels"), join(folder, "b.PNG"), null);
  expect((await readdir(folder)).sort()).toEqual(["a.json", "a.png", "b.PNG", "b.json"]);
  expect(await readFile(join(folder, "a.png"), "utf8")).toBe("16 bit");
  const a = await json("a.json"), b = await json("b.json");
  expect(a).toMatchObject({ side: "L", source: { seqExact: "9007199254741097" }, selectedCell: { row: 1, column: 2 }, png_bit_depth: 16, sample_scale: 257, accessories: { peers: {} } });
  expect(a).not.toHaveProperty("pixels");
  expect(b).toMatchObject({ side: "R", selectedCell: null, png_bit_depth: 8 });
  expect(b).not.toHaveProperty("accessories");
});

it("a cell the frame does not have is none", async () => {
  await saveFrozenFrame("L", frozen("pixels"), join(folder, "a.png"), { row: 9, column: 9 });
  expect((await json("a.json")).selectedCell).toBeNull();
});

it("leaves nothing behind when the picture cannot be drawn, and takes no relative path", async () => {
  const broken = frozen("checker");
  broken.frame.channels = 0;
  await expect(saveFrozenFrame("L", broken, join(folder, "a.png"))).rejects.toThrow("Invalid frame layout");
  expect(await readdir(folder)).toEqual([]);
  await expect(saveFrozenFrame("L", frozen("checker"), "a.png")).rejects.toThrow("absolute");
});
