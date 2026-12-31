import { expect, it } from "vitest";
import { inOrder, metaLine } from "@src/capture/meta-line";

it("puts size, channels and exposure in one line, from the picture where the data has none", () => {
  expect(metaLine({ shape: [1080, 1440], channels: 4, exposure: 4400 }, null)).toBe("1440×1080 · 4 ch · 4.40 ms");
  expect(metaLine({ note: "raw" }, { shape: [1080, 1440], channels: 3 })).toBe("1440×1080 · 3 ch");
  expect(metaLine(null, null)).toBe("—");
});

it("shows the cameras left to right, then the newest", () => {
  expect(inOrder(["older", "left", "center", "right", "newer"], name => name)).toEqual(["left", "center", "right", "newer", "older"]);
});
