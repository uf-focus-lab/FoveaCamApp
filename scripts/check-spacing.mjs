#!/usr/bin/env node
// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The spacing gate: every margin, padding, gap, offset, radius and font size in app/src and
// app/modules is a token of app/src/tokens.css, and only app/src/ui sizes or styles a control.
// spec: docs/spec/application/design-language.md#4-spacing--layout
//
// Files not converted yet stand in spacing-debt.json with their number of literals. A number may
// only fall: `node scripts/check-spacing.mjs --lower` writes the lower ones, never a higher one.

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, ".."), APP = join(ROOT, "app"), DEBT = join(import.meta.dirname, "spacing-debt.json");

const SPACING = /^(margin|padding|inset)(-(top|right|bottom|left|block|inline)(-(start|end))?)?$|^((row|column)-)?gap$|^(top|right|bottom|left)$/;
const RADIUS = /^border-([a-z]+-)*radius$/;
/** Any but 0, the 1 px of a border and the whole window. */
const LENGTH = /(?<![\w#.-])[-+]?((?:\d*\.)?\d+)(px|em|rem|ch|ex|vw|vh|cqw|cqi)\b/g;
const literal = (value) => [...value.matchAll(LENGTH)].some(([, size, unit]) => Number(size) !== 0 && !["1px", "100vw", "100vh"].includes(size + unit));
/** Marks at a place on a scale: their offsets are data. */
const GEOMETRY = new Set(["app/src/ui/RangeSlider.vue", "app/src/ui/UiPosView.vue", "app/src/ui/UiDial.vue"]);
const REACH_IN = /:deep\([^)]*\.(ui-(?!controls)|range-slider)[\w-]*|(^|[\s>+~(])\.(ui-(?!controls\b|refused\b)[\w-]+|range-slider[\w-]*)(?=[^{]*$)/;

/** What `text`, the CSS of a file, says that a token should. */
export function literals(text, { library = false, geometry = false } = {}) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/(^|\s)\/\/.*$/gm, "$1");
  const found = [];
  const add = (index, what) => found.push({ line: css.slice(0, index).split("\n").length, what: what.trim().replace(/\s+/g, " ") });
  for (const { 1: property, 2: value, index } of css.matchAll(/(?<=[{;\s]|^)(--?[\w-]+|[\w-]+)\s*:\s*([^;{}]+)(?=[;}]|$)/g)) {
    const wrong = geometry && SPACING.test(property) ? false : SPACING.test(property) || RADIUS.test(property) ? literal(value)
      : property === "font-size" || property === "font" ? literal(value)
      : !library && /^--(ui-control-height|range-slider-height)$/.test(property);
    if (wrong) add(index, `${property}: ${value}`);
  }
  if (!library) for (const { 1: selector, index } of css.matchAll(/(?<=[;{}]|^)([^;{}@]+)\{/g))
    if (REACH_IN.test(selector)) add(index + selector.search(/\S/), `${selector} { }`);
  return found.sort((a, b) => a.line - b.line);
}

/** The style blocks of a component, on their own lines. */
export const stylesOf = (vue) => {
  let end = 0, css = "";
  for (const block of vue.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)) {
    const start = block.index + block[0].indexOf(">") + 1;
    css += vue.slice(end, start).replace(/[^\n]/g, "") + block[1];
    end = start + block[1].length;
  }
  return css;
};

/** Which files broke the rule, and which may lower their number. */
export function judge(counts, debt) {
  const names = [...new Set([...Object.keys(counts), ...Object.keys(debt)])];
  return {
    worse: names.filter((name) => (counts[name] ?? 0) > (debt[name] ?? 0)),
    better: names.filter((name) => (counts[name] ?? 0) < (debt[name] ?? 0)),
  };
}

function main() {
  const all = {};
  for (const top of ["src", "modules"]) for (const file of readdirSync(join(APP, top), { recursive: true }).sort()) {
    if (!/\.(vue|css|scss)$/.test(file)) continue;
    const name = `app/${top}/${file}`, text = readFileSync(join(ROOT, name), "utf8");
    const found = literals(file.endsWith(".vue") ? stylesOf(text) : text, { library: name.startsWith("app/src/ui/"), geometry: GEOMETRY.has(name) });
    if (found.length && name !== "app/src/tokens.css") all[name] = found;
  }
  const debt = JSON.parse(readFileSync(DEBT, "utf8"));
  const counts = Object.fromEntries(Object.entries(all).map(([name, found]) => [name, found.length]));
  const { worse, better } = judge(counts, debt);
  for (const name of worse) {
    console.error(`${name}: ${counts[name]} literals, ${debt[name] ?? 0} allowed`);
    for (const { line, what } of all[name]) console.error(`  ${line}: ${what}`);
  }
  if (process.argv.includes("--lower")) {
    const lower = Object.fromEntries(Object.entries(debt).map(([name, n]) => [name, Math.min(n, counts[name] ?? 0)]).filter(([, n]) => n));
    writeFileSync(DEBT, JSON.stringify(lower, null, 2) + "\n");
  } else if (better.length) {
    console.error(`Fewer literals than allowed, run node scripts/check-spacing.mjs --lower:\n  ${better.join("\n  ")}`);
    process.exitCode = 1;
  }
  if (worse.length) process.exitCode = 1;
  const left = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(`${left} literals left in ${Object.keys(counts).length} files`);
}

if (process.argv[1] === import.meta.filename) main();
