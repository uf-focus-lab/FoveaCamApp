import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const MODULE = resolve(__dirname, "../modules/calibrate-dynamics");
const TOKENS = readFileSync(resolve(__dirname, "../src/tokens.css"), "utf8");
const source = (name: string) => readFileSync(resolve(MODULE, name), "utf8");

/** One declaration of a rule in a component's style, in px, with `ch` and `em` at the footer's 11 px mono font. */
const CH = 0.62 * 11, EM = 11;
function px(file: string, selector: string, property: string) {
  const style = source(file).split("<style")[1];
  const rule = style.match(new RegExp(`(^|\\n)${selector.replace(/[.]/g, "\\.")}\\s*\\{([^}]*)\\}`))?.[2];
  const value = rule?.match(new RegExp(`(?:^|;|\\s)${property}:\\s*([^;]+);`))?.[1].trim();
  if (!value) throw new Error(`${file} ${selector} has no ${property}`);
  const token = (t: string) => TOKENS.split(`${t.slice(4, -1)}: `)[1].split(";")[0];
  const term = (each: string): number => { const t = each.startsWith("var(") ? token(each) : each; return t.endsWith("ch") ? parseFloat(t) * CH : t.endsWith("em") ? parseFloat(t) * EM : parseFloat(t); };
  return value.replace(/^calc\((.*)\)$/, "$1").split("+").reduce((sum, t) => sum + term(t.trim()), 0);
}

describe("Mirror Dynamics records footer", () => {
  it("fits the 1100 px window with three open conflicts and Keep | Replace on both eyes, and 800 px with the save row below", () => {
    const window = 1100, livePadding = 2 * 8, control = 22;
    const gap = px("MirrorRecords.vue", ".axis-pair", "gap");
    // An axis: X, stored f₀, mark, saved f₀, then the fate glyph and the choice slot Keep | Replace fills.
    const axis = CH + 2 * px("MirrorRecords.vue", ".axis-pair .num", "inline-size") + px("MirrorRecords.vue", ".mark", "inline-size")
      + 12 + gap + px("MirrorRecords.vue", ".choice-slot", "inline-size") + 4 * gap + px("MirrorRecords.vue", ".axis-pair", "margin-right");
    expect(px("MirrorRecords.vue", ".choice-slot", "inline-size")).toBeGreaterThanOrEqual(2 * px("KeepReplace.vue", ".keep-replace button", "inline-size") + 4 * CH);
    const table = 12 + CH + 2 * axis;
    const row = px("MirrorRecords.vue", ".slot", "min-width") + "Provisional…".length * CH + 16 + 14 + 4 * CH + 4 * px("MirrorRecords.vue", ".save-row", "gap");
    const section = control + table + row + 2 * px("MirrorRecords.vue", ".records", "gap");
    const footer = section + px("index.vue", "footer", "gap") + control;
    expect(footer).toBeLessThanOrEqual(window - livePadding);
    // The full table: twelve values of at most five characters, two marks and the same choice slot, with the save row stacked beside it.
    const full = 12 * (5 * CH + 12) + 2 * (CH + 12) + 12 + gap + px("MirrorRecords.vue", ".choice-slot", "inline-size") + 12;
    expect(footer - table - row + full + px("MirrorRecords.vue", ".slot", "min-width")).toBeLessThanOrEqual(window - livePadding);
    expect(footer - row - px("MirrorRecords.vue", ".records", "gap")).toBeLessThanOrEqual(800 - livePadding);
  });
});

describe("Mirror Dynamics conflict cause", () => {
  it("reads the fit's f₀ against the stored one as a signed Hz gap", async () => {
    const { gapText } = await import("@modules/calibrate-dynamics/ResonanceStrip.vue");
    expect(gapText(316.6, 319.6)).toBe("−3.0");
    expect(gapText(320.04, 320)).toBe("+0.0");
    expect(gapText(330.3, 320)).toBe("+10.3");
  });
});
