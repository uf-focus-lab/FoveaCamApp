#!/usr/bin/env node
// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The spacing gate: every margin, padding, gap, offset, radius, font size and size in app/src and
// app/modules, in a style block, a variable or an inline style, is a token of app/src/tokens.css,
// and only app/src/ui sizes or styles a control.
// spec: docs/spec/application/design-language.md#4-spacing--layout

import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, ".."), APP = join(ROOT, "app");

const SPACING = /^(margin|padding|inset)(-(top|right|bottom|left|block|inline)(-(start|end))?)?$|^((row|column)-)?gap$|^(top|right|bottom|left)$/;
/** Where something stands over another: at the height of that. */
const OFFSET = /^(top|right|bottom|left|inset.*)$/;
const RADIUS = /^border-([a-z]+-)*radius$/;
const SIZE = /^((min|max)-)?(width|height|inline-size|block-size)$|^flex(-basis)?$|^line-height$|^grid(-template|-auto)?(-rows|-columns)?$/;
const LENGTH = /(?<![\w#.-])[-+]?((?:\d*\.)?\d+)(px|em|rem|ch|ex|lh|pt|vw|vh|vmin|vmax|cqw|cqh|cqi|cqb)\b/g;
const lengths = (value) => [...value.matchAll(LENGTH)].map(([, size, unit]) => ({ size: Number(size), unit })).filter(({ size }) => size !== 0);
/** Any but the 1 px of a border and the whole window. */
const literal = (value) => lengths(value).some(({ size, unit }) => !(size === 1 && unit === "px") && !(size === 100 && /^[vc]/.test(unit)));
/** Below this a width, or a square, is a mark or an icon; `ch` counts the characters a read-out keeps
 *  room for, and a share of the window or of a container is a layout. */
const MARK_PX = 20;
/** A row of text is higher than this; what is not is a bar or a stroke. */
const STROKE_PX = 11;
const sized = (value, mark = MARK_PX) => lengths(value).some(({ size, unit }) => unit === "px" ? size >= mark : /^(em|rem|lh|pt)$/.test(unit));
const HEIGHT = /^((min|max)-)?(height|block-size)$|^line-height$|^grid(-template|-auto)-rows$/;
const WIDTH = /(?:^|;)\s*(?:width|inline-size)\s*:\s*([^;]+)/;
/** Where a page turns over, in px of the window: one list, so that two pages do not turn a few pixels apart. */
const WINDOW_BREAKPOINTS = new Set([420, 700, 900, 1000, 1100, 1280]);
/** Where a read-out or a column no longer fits its container, in px of the container. */
const CONTAINER_BREAKPOINTS = new Set([200, 209, 255, 270, 279, 280, 300, 320, 345, 352, 380, 520, 600, 625, 640, 700, 850, 860, 1000, 1050]);
/** `n * var(--name)` or the reverse, but for the opposite of a step. */
const times = (value, name) => [...value.matchAll(new RegExp(`([\\d.]+)\\s*\\*\\s*var\\(--${name}|var\\(--${name}[\\w-]*\\)\\s*\\*\\s*([\\d.]+)`, "g"))].some(([, a, b]) => Number(a ?? b) !== 1);
/** A step built from other tokens: from the height or the width of something, from two steps, or a multiple of one. */
const built = (value) => /var\(--(h|w|fs)-/.test(value) || times(value, "sp-") || /var\(--sp-\d+\)\s*[-+]\s*(-?[\d.]+\s*\*\s*)?var\(--sp-/.test(value);
/** A number that a search and replace glued to a token. */
const GLUED = /[\w.]var\(/;
/** Marks at a place on a scale and the room for its numbers: their offsets are data. */
const GEOMETRY = new Set(["app/src/ui/RangeSlider.vue", "app/src/ui/UiPosView.vue", "app/src/ui/UiDial.vue", "app/modules/calibrate-dynamics/ResponsePlot.vue", "app/modules/calibrate-dynamics/ResonanceStrip.vue"]);
/** Plots and pictures, by their selector: their own sizes are the drawing's. */
const DRAWINGS = {
  "app/modules/calibrate-dynamics/OfflineAnalysis.vue": /^\.image$/,
  "app/modules/calibrate-dynamics/PatternPicture.vue": /^\.(strip|room)$/,
  "app/modules/calibrate-dynamics/ResonanceStrip.vue": /^\.track$/,
  "app/modules/calibrate-dynamics/ResponsePlot.vue": /^\.graph$/,
  "app/modules/mirror-link/CheckerIntensityPanel.vue": /^\.intensity-panel$/,
  "app/modules/mirror-link/CheckerView.vue": /^\.frozen-scan$/,
  "app/modules/mirror-link/ScanPatternPane.vue": /^\.outcome$/, // the scan scope
  "app/modules/mirror-link/index.vue": /^\.decoder-column$/, // the decoder's picture
};
/** The numbers on the axes of a plot: the one use of the 10 px size. */
const TICKS = {
  "app/modules/calibrate-dynamics/ResonanceLadder.vue": /^(\.[xy]-axis|\.thumb-labels span)$/,
  "app/modules/calibrate-dynamics/ResonanceStrip.vue": /^\.ticks$/,
  "app/modules/calibrate-dynamics/ResponsePlot.vue": /^text$/,
  "app/modules/mirror-link/CheckerIntensityPanel.vue": /^text$/,
};
/** A width that fewer files use is a literal with a name. */
const TOKEN_FILES = 4;
/** An icon in a button, sized by its height. */
const ICON = /svg\)?$/;
const REACH_IN = /:deep\([^)]*\.(ui-(?!controls)|range-slider)[\w-]*|(^|[\s>+~(])\.(ui-(?!controls\b|refused\b|small\b)[\w-]+|range-slider[\w-]*)(?=[^{]*$)/;
/** A control that a page draws itself; a button without a frame is a row, a step or a column's head. */
const OWN_FIELD = /(^|[\s,>+~])(input|select|textarea)(?![\w-])[^{]*$/, OWN_BUTTON = /(^|[\s,>+~])button(?![\w-])[^{]*$/;
const FIELD_LOOK = /^(border|outline|background|height|block-size|line-height)$/;

/** What `text`, the CSS of a file, says that a token should. The library alone sets the sizes of controls. */
export function literals(text, { library = false, geometry = false, drawing, ticks } = {}) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/(^|\s)\/\/.*$/gm, "$1");
  const found = [];
  const add = (index, what) => found.push({ line: css.slice(0, index).split("\n").length, what: what.trim().replace(/\s+/g, " ") });
  const rules = [...css.matchAll(/(?<=[;{}]|^)([^;{}]+)\{([^{}]*)/g)].map(({ 1: selector, 2: body, index }) => ({ selector: selector.trim(), body, index }));
  const wrong = (property, value, { selector = "", body = "" } = {}) => {
    if (GLUED.test(value) || !library && times(value, "w-")) return true;
    if (!library && !ticks?.test(selector) && value.includes("--fs-xs")) return true;
    if (SPACING.test(property)) return !geometry && (literal(value) || !library && (OFFSET.test(property) ? times(value, "sp-") : built(value)));
    if (RADIUS.test(property) || property === "font-size" || property === "font") return literal(value);
    if (library) return false;
    if (SIZE.test(property)) {
      if (drawing?.test(selector)) return false;
      const square = body.match(WIDTH)?.[1].trim() === value.trim() || ICON.test(selector);
      return sized(value, HEIGHT.test(property) && !square ? STROKE_PX : MARK_PX);
    }
    return property.startsWith("--") && (/^--(ui-control-height|range-slider-height)$/.test(property) || literal(value));
  };
  for (const { 1: property, 2: value, index } of css.matchAll(/(?<=[{;\s]|^)(--?[\w-]+|[\w-]+)\s*:\s*([^;{}]+)(?=[;}]|$)/g))
    if (wrong(property, value, rules.findLast((rule) => rule.index <= index))) add(index, `${property}: ${value}`);
  for (const { 0: query, 1: kind, index } of css.matchAll(/@(media|container)[^{]*/g))
    if (query.includes("var(") || !library && lengths(query).some(({ size, unit }) => unit !== "px" || !(kind === "media" ? WINDOW_BREAKPOINTS : CONTAINER_BREAKPOINTS).has(size))) add(index, query);
  if (!library) for (const { 1: selector, 2: body, index } of css.matchAll(/(?<=[;{}]|^)([^;{}@]+)\{(?=([^{}]*))/g)) {
    if (REACH_IN.test(selector)) add(index + selector.search(/\S/), `${selector} { }`);
    if (body.split(";").some((each) => {
      const [property, value = ""] = each.split(":").map((part) => part.trim());
      return (OWN_FIELD.test(selector) && FIELD_LOOK.test(property) || OWN_BUTTON.test(selector) && property === "border")
        && !/^(0|none|inherit|transparent|100%)$/.test(value);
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

function main() {
  let count = 0;
  const tokens = [...readFileSync(join(APP, "src/tokens.css"), "utf8").matchAll(/^\s*(--w-[\w-]+)\s*:/gm)].map(([, name]) => ({ name, files: 0 }));
  for (const top of ["src", "modules"]) for (const file of readdirSync(join(APP, top), { recursive: true }).sort()) {
    if (!/\.(vue|css|scss)$/.test(file) || file === "tokens.css") continue;
    const name = `app/${top}/${file}`, text = readFileSync(join(ROOT, name), "utf8");
    const kind = { library: name.startsWith("app/src/ui/"), geometry: GEOMETRY.has(name), drawing: DRAWINGS[name], ticks: TICKS[name] };
    for (const token of tokens) if (new RegExp(`var\\(${token.name}[,)]`).test(text)) token.files++;
    const found = file.endsWith(".vue") ? [...literals(stylesOf(text), kind), ...inlineLiterals(text, kind)] : literals(text, kind);
    for (const { line, what } of found) console.error(`${name}:${line}: ${what}`);
    count += found.length;
  }
  for (const { name, files } of tokens) if (files < TOKEN_FILES) { console.error(`app/src/tokens.css: ${name}: used by ${files} files`); count++; }
  if (count) process.exitCode = 1;
  console.log(`${count} literals`);
}

if (process.argv[1] === import.meta.filename) main();
