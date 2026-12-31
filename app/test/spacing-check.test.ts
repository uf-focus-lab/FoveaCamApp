// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { inlineLiterals, literals, stylesOf } from "../../scripts/check-spacing.mjs";

const what = (css: string, kind = {}) => literals(css, kind).map((each: { what: string }) => each.what);

it("asks a token of every margin, gap, offset, radius and font size", () => {
  expect(what("a { margin: 0 auto; padding: var(--sp-8) 50%; gap: calc(var(--sp-4) + 1px); margin-left: calc(-1 * var(--sp-4)); width: 8ch; }")).toEqual([]);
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
  expect(what(".plot { height: 92px; } .row { height: 92px; }", { drawing: /^\.plot$/ })).toEqual(["height: 92px"]);
});

it("asks a token of a row's height at any size, not of a square, an icon or a bar", () => {
  expect(what(".row { height: 14px; line-height: 14px; }")).toEqual(["height: 14px", "line-height: 14px"]);
  expect(what("i { width: 14px; height: 14px; } .b svg { height: 14px; } .bar { height: 6px; }")).toEqual([]);
});

it("knows the widths where a layout turns over", () => {
  expect(what("@media (max-width: 1000px) { a { gap: 0; } } @container (max-width: 1003px) { a { gap: 0; } }")).toEqual(["@container (max-width: 1003px)"]);
});

it("takes a step as it is: no multiple, no sum, and no height or width for one", () => {
  const wrong = ["gap: calc(3 * var(--sp-4))", "padding: calc(var(--sp-8) * 3)", "margin: calc(var(--sp-12) + var(--sp-6))", "padding-top: var(--h-caption)", "row-gap: calc(var(--sp-8) + var(--w-label))"];
  expect(what(`a { ${wrong.join("; ")}; }`)).toEqual(wrong);
  expect(what("a { padding-bottom: calc(var(--sp-8) + var(--drawer)); bottom: var(--h-caption); }")).toEqual([]);
});

it("takes no multiple of a width, no token inside a query and none that a replace has cut", () => {
  expect(what("a { max-width: calc(3 * var(--w-slider)); } b { max-width: calc(var(--w-slider) + var(--w-label)); }")).toEqual(["max-width: calc(3 * var(--w-slider))"]);
  expect(what("@media (max-height: 4var(--h-caption)) { a { height: 1var(--h-row); } }")).toEqual(["height: 1var(--h-row)", "@media (max-height: 4var(--h-caption))"]);
  expect(what("@container (width < var(--w-slider)) { a { gap: 0; } }", { library: true })).toHaveLength(1);
});

it("keeps the 10 px size for the numbers of an axis", () => {
  expect(what(".ticks { font-size: var(--fs-xs); } .cause { font: var(--fs-xs) serif; }", { ticks: /^\.ticks$/ })).toEqual(["font: var(--fs-xs) serif"]);
});

it("finds a control that a page draws itself, and an inline style", () => {
  expect(what("label input { border: 1px solid red; } input:focus { color: red; }")).toEqual(["label input { a control of its own }"]);
  expect(what(".row button { border: 0; } .tag button { border: 1px solid red; }")).toEqual([".tag button { a control of its own }"]);
  const vue = `<template>\n<b style="padding: 4em" /><i :style="{ marginTop: '7px', left: at + 'px' }" />\n</template>`;
  expect(inlineLiterals(vue)).toEqual([{ line: 2, what: "style padding: 4em" }, { line: 2, what: "style margin-top: 7px" }]);
});

it("names the line in the component, and skips comments", () => {
  const vue = "<template/>\n<style>\n/* gap: 3px */\na { gap: 3px; }\n</style>";
  expect(literals(stylesOf(vue))).toEqual([{ line: 4, what: "gap: 3px" }]);
});
