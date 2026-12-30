// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { judge, inlineLiterals, literals, stylesOf } from "../../scripts/check-spacing.mjs";

const what = (css: string, kind = {}) => literals(css, kind).map((each: { what: string }) => each.what);

it("asks a token of every margin, gap, offset, radius and font size", () => {
  expect(what("a { margin: 0 auto; padding: var(--sp-8) 50%; gap: calc(2 * var(--sp-4) + 1px); width: 8ch; }")).toEqual([]);
  expect(what("a { margin: 0 3px; gap: .5em; top: -2px; border-radius: 4px; font: 9px serif; font-size: 1.2em }"))
    .toEqual(["margin: 0 3px", "gap: .5em", "top: -2px", "border-radius: 4px", "font: 9px serif", "font-size: 1.2em"]);
});

it("keeps the look of controls in the library", () => {
  const css = "main { --ui-control-height: 20px; .ui-button { color: red; } :deep(.ui-row) { color: red; } }";
  expect(what(css)).toHaveLength(3);
  expect(what(css, { library: true })).toEqual([]);
});

it("asks a token of sizes and variables, not of marks", () => {
  expect(what("a { --side: 30px; width: 7px; height: calc(2 * var(--h-row)); min-width: 40px; grid-template-columns: 1fr 90px; }"))
    .toEqual(["--side: 30px", "min-width: 40px", "grid-template-columns: 1fr 90px"]);
  expect(what("a { height: 92px; }", { drawing: true })).toEqual([]);
});

it("takes no multiple of a step for a larger gap", () => {
  expect(what("a { gap: calc(3 * var(--sp-4)); padding: calc(var(--sp-8) * 3); }")).toEqual(["padding: calc(var(--sp-8) * 3)"]);
});

it("finds a control that a page draws itself, and an inline style", () => {
  expect(what("label input { border: 1px solid red; } input:focus { color: red; }")).toEqual(["label input { a control of its own }"]);
  const vue = `<template>\n<b style="padding: 4em" /><i :style="{ marginTop: '7px', left: at + 'px' }" />\n</template>`;
  expect(inlineLiterals(vue)).toEqual([{ line: 2, what: "style padding: 4em" }, { line: 2, what: "style margin-top: 7px" }]);
});

it("names the line in the component, and skips comments", () => {
  const vue = "<template/>\n<style>\n/* gap: 3px */\na { gap: 3px; }\n</style>";
  expect(literals(stylesOf(vue))).toEqual([{ line: 4, what: "gap: 3px" }]);
});

it("lets the debt only fall", () => {
  expect(judge({ a: 3, b: 1, c: 1 }, { a: 2, b: 2, d: 1 })).toEqual({ worse: ["a", "c"], better: ["b", "d"] });
});
