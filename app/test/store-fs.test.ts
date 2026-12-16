import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as store from "../orchestrator/store";

let root: string;
const saved = process.env.FOVEA_DATA_PATH;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "store-fs-"));
  process.env.FOVEA_DATA_PATH = root;
  mkdirSync(join(root, "store"), { recursive: true });
});
afterEach(() => {
  process.env.FOVEA_DATA_PATH = saved;
});

describe("store fs", () => {
  it("returns the fallback for a missing document", async () => {
    expect(await store.read(["absent"], { d: 1 })).toEqual({ d: 1 });
  });

  it("moves an unparsable document aside instead of letting a write replace it", async () => {
    const file = join(root, "store", "calib.json");
    writeFileSync(file, '{"k": [1, 2');
    const seen: string[] = [];
    const off = store.onCorrupt((_f, movedTo) => seen.push(movedTo));
    expect(await store.read(["calib"], {})).toEqual({});
    off();
    const kept = readdirSync(join(root, "store")).filter((f) => f.startsWith("calib.json.corrupt-"));
    expect(kept).toHaveLength(1);
    expect(seen).toEqual([join(root, "store", kept[0]!)]);
    expect(readFileSync(join(root, "store", kept[0]!), "utf8")).toBe('{"k": [1, 2');
    await store.write(["calib"], { fresh: true });
    expect(await store.list()).toEqual(["calib"]);
  });

  it("treats an empty document as corrupt", async () => {
    writeFileSync(join(root, "store", "empty.json"), "  \n");
    expect(await store.read(["empty"], { d: 1 })).toEqual({ d: 1 });
    expect(readdirSync(join(root, "store")).some((f) => f.startsWith("empty.json.corrupt-"))).toBe(true);
  });

  it("refuses segments that escape the store", async () => {
    for (const bad of [[".."], ["a", "..", "..", "x"], ["a/b"], ["a\\b"], [""], ["."]]) {
      expect(() => store.read(bad, null)).toThrow();
      expect(() => store.storeFile(bad)).toThrow();
    }
    await expect(store.list("..")).rejects.toThrow();
    expect(store.storeFile(["calibration", "abc"])).toBe(join(root, "store", "calibration", "abc.json"));
  });
});
