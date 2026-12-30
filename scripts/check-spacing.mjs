#!/usr/bin/env node
// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The spacing gate: every margin, padding, gap, offset, radius, font size and size in app/src and
// app/modules, in a style block, a variable or an inline style, is a token of app/src/tokens.css,
// and only app/src/ui sizes or styles a control.
// spec: docs/spec/application/design-language.md#4-spacing--layout
//
// Files not converted yet stand in spacing-debt.json with their number of literals. A number may
// only fall: `node scripts/check-spacing.mjs --lower` writes the lower ones, never a higher one.
// `--list` prints every literal that is left.

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, ".."), APP = join(ROOT, "app"), DEBT = join(import.meta.dirname, "spacing-debt.json");

const SPACING = /^(margin|padding|inset)(-(top|right|bottom|left|block|inline)(-(start|end))?)?$|^((row|column)-)?gap$|^(top|right|bottom|left)$/;
const RADIUS = /^border-([a-z]+-)*radius$/;
const SIZE = /^((min|max)-)?(width|height|inline-size|block-size)$|^flex(-basis)?$|^line-height$|^grid(-template|-auto)?(-rows|-columns)?$/;
const LENGTH = /(?<![\w#.-])[-+]?((?:\d*\.)?\d+)(px|em|rem|ch|ex|lh|pt|vw|vh|vmin|vmax|cqw|cqh|cqi|cqb)\b/g;
const lengths = (value) => [...value.matchAll(LENGTH)].map(([, size, unit]) => ({ size: Number(size), unit })).filter(({ size }) => size !== 0);
/** Any but the 1 px of a border and the whole window. */
const literal = (value) => lengths(value).some(({ size, unit }) => !(size === 1 && unit === "px") && !(size === 100 && /^[vc]/.test(unit)));
/** Below this it is a mark or an icon; `ch` counts the characters a read-out keeps room for, and a
 *  share of the window or of a container is a layout. */
const MARK_PX = 20;
const sized = (value) => lengths(value).some(({ size, unit }) => unit === "px" ? size >= MARK_PX : /^(em|rem|lh|pt)$/.test(unit));
/** The largest step between two things, and what a multiple of a step may come to. */
const LARGEST_STEP = 12;
const multiple = (value) => [...value.matchAll(/([\d.]+)\s*\*\s*var\(--sp-(\d+)\)|var\(--sp-(\d+)\)\s*\*\s*([\d.]+)/g)]
  .some(([, a, step, stepFirst, b]) => Number(a ?? b) * Number(step ?? stepFirst) > LARGEST_STEP);
/** Marks at a place on a scale and the room for its numbers: their offsets are data. */
const GEOMETRY = new Set(["app/src/ui/RangeSlider.vue", "app/src/ui/UiPosView.vue", "app/src/ui/UiDial.vue", "app/modules/calibrate-dynamics/ResponsePlot.vue", "app/modules/calibrate-dynamics/ResonanceStrip.vue"]);
/** Plots and pictures: their own sizes are the drawing's. */
const DRAWINGS = /\/(calibrate-dynamics\/(OfflineAnalysis|Pa\w+Picture|VerifyPicture|\w+Plot|Resonance\w+|ResponseFigures)|calibrate-rig\/CoverageMap|mirror-link\/Checker\w+|mirror-link\/(ScanDial|ZigzagControls))\.vue$/;
const REACH_IN = /:deep\([^)]*\.(ui-(?!controls)|range-slider)[\w-]*|(^|[\s>+~(])\.(ui-(?!controls\b|refused\b|small\b)[\w-]+|range-slider[\w-]*)(?=[^{]*$)/;
/** A control that a page draws itself. */
const OWN_CONTROL = /(^|[\s,>+~])(input|select|textarea)(?![\w-])[^{]*$/;
const CONTROL_LOOK = /^(border|outline|background|height|block-size|line-height)$/;

/** What `text`, the CSS of a file, says that a token should. The library alone sets the sizes of controls. */
export function literals(text, { library = false, geometry = false, drawing = false } = {}) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/(^|\s)\/\/.*$/gm, "$1");
  const found = [];
  const add = (index, what) => found.push({ line: css.slice(0, index).split("\n").length, what: what.trim().replace(/\s+/g, " ") });
  const wrong = (property, value) => SPACING.test(property) ? !geometry && (literal(value) || multiple(value))
    : RADIUS.test(property) || property === "font-size" || property === "font" ? literal(value)
    : library ? false
    : SIZE.test(property) || property === "--ui-dial-size" ? !drawing && sized(value)
    : property.startsWith("--") ? /^--(ui-control-height|range-slider-height)$/.test(property) || literal(value)
    : false;
  for (const { 1: property, 2: value, index } of css.matchAll(/(?<=[{;\s]|^)(--?[\w-]+|[\w-]+)\s*:\s*([^;{}]+)(?=[;}]|$)/g))
    if (wrong(property, value)) add(index, `${property}: ${value}`);
  if (!library) for (const { 1: selector, 2: body, index } of css.matchAll(/(?<=[;{}]|^)([^;{}@]+)\{(?=([^{}]*))/g)) {
    if (REACH_IN.test(selector)) add(index + selector.search(/\S/), `${selector} { }`);
    if (OWN_CONTROL.test(selector) && body.split(";").some((each) => {
      const [property, value = ""] = each.split(":").map((part) => part.trim());
      return CONTROL_LOOK.test(property) && !/^(0|none|inherit|transparent|100%)$/.test(value);
    })) add(index + selector.search(/\S/), `${selector} { a control of its own }`);
  }
  return found.sort((a, b) => a.line - b.line);
}

/** The same of a template's `style` and `:style`: a number that the script computes is data. */
export function inlineLiterals(vue, kind = {}) {
  const template = vue.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/g, (block) => block.replace(/[^\n]/g, " "));
  const found = [];
  for (const { 1: bound, 2: value, index } of template.matchAll(/(?<=\s)(:|v-bind:)?style="([^"]*)"/g)) {
    const css = bound
      ? [...value.matchAll(/['"]?([\w-]+)['"]?\s*:\s*[^,}]*?['`]([^'`]*)['`]/g)].map(([, name, text]) => `${name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())}: ${text.replace(/\$\{[^}]*\}\w*/g, "")}`).join("; ")
      : value;
    const line = template.slice(0, index).split("\n").length;
    for (const { what } of literals(css, kind)) found.push({ line, what: `style ${what}` });
  }
  return found;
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
    const kind = { library: name.startsWith("app/src/ui/"), geometry: GEOMETRY.has(name), drawing: DRAWINGS.test(name) };
    const found = file.endsWith(".vue") ? [...literals(stylesOf(text), kind), ...inlineLiterals(text, kind)] : literals(text, kind);
    if (found.length && name !== "app/src/tokens.css") all[name] = found;
  }
  const debt = JSON.parse(readFileSync(DEBT, "utf8"));
  const counts = Object.fromEntries(Object.entries(all).map(([name, found]) => [name, found.length]));
  const { worse, better } = judge(counts, debt);
  const wanted = process.argv.includes("--list") ? Object.keys(counts) : worse;
  for (const name of wanted) {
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
