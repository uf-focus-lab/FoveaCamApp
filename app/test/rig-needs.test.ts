import { expect, it } from "vitest";
import { gapOf, lacking, missingParts } from "@lib/rig-needs";
import type { PartId } from "@lib/rig-cards";

const cards = (found: Partial<Record<PartId, boolean | null>>) =>
  (["R", "controller", "C", "L"] as const).map((part) => ({ part, found: part in found ? found[part]! : true }));

it("names what was looked for and not found, in the order of the pictures", () => {
  expect(missingParts(cards({}))).toEqual([]);
  expect(missingParts(cards({ R: null, controller: null }))).toEqual([]);
  expect(missingParts(cards({ R: false, L: false, controller: false }))).toEqual(["L", "R", "controller"]);
});

it("tells the gap as a count of cameras and the parts", () => {
  expect(gapOf([])).toBeNull();
  expect(gapOf(["R"])).toEqual({ found: "2/3", cameras: ["R"], controller: false, title: "Not found: Right Fovea" });
  expect(gapOf(["controller"])).toMatchObject({ found: "3/3", cameras: [], controller: true });
});

it("holds against an app only the parts it needs", () => {
  expect(lacking("mirror-link", ["R"], 2)).toBe("Not found: Right Fovea");
  expect(lacking("single-capture", ["L", "R"], 1)).toBeNull();
  expect(lacking("manage-cameras", ["L", "C", "R"], 0)).toBe("No camera found");
  expect(lacking("manage-cameras", [], null)).toBeNull();
  expect(lacking("playground", ["L", "C", "R", "controller"], 0)).toBeNull();
});
