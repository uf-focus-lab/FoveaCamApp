#!/usr/bin/env node
// The calibration target's layout and pictures, from app/lib/target-pattern.ts.
//   node scripts/target-pattern.mjs fixture          app/test/fixtures/target-pattern.json
//   node scripts/target-pattern.mjs preview DIR      the assumed display's SVGs, and target.html: both as the rig sees them
//   node scripts/target-pattern.mjs layout JSON      layout of one TargetSpec, on stdout
//   node scripts/target-pattern.mjs viewer DIR WIDTHxHEIGHT DPR   the target at 1.5 and 3 m as a calibrated 27 inch TeleCanvas viewer
//                                                    draws it: target-*.html for a screenshot, target-*.json for target-detect.py
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_DISPLAY, displayPitch, layoutTarget, targetSvg } from "../app/lib/target-pattern.ts";

/** Dots as [id, u, v] and markers as [id, u, v]: a layout for the numpy oracles. */
const compact = layout => ({ ...layout, dots: layout.dots.map(d => [d.id, d.u, d.v]), markers: layout.markers.map(m => [m.id, m.u, m.v]) });
const placement = (distanceMm, revision) => layoutTarget({ ...DEFAULT_DISPLAY, scale: "display", distanceMm, revision });
const [command, argument, ...rest] = process.argv.slice(2);

if (command === "fixture") {
  const file = new URL("../app/test/fixtures/target-pattern.json", import.meta.url);
  writeFileSync(file, JSON.stringify({ generator: "node scripts/target-pattern.mjs fixture", layouts: [placement(1500, 1), placement(3000, 2)].map(compact) }) + "\n");
} else if (command === "preview" && argument) {
  mkdirSync(argument, { recursive: true });
  const figures = [[1500, 1], [3000, 2]].map(([d, revision]) => {
    const layout = placement(d, revision), name = `target-${d / 1000}m.svg`;
    writeFileSync(join(argument, name), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${layout.width} ${layout.height}">${targetSvg(layout)}</svg>\n`);
    // One CSS pixel is one pixel of the wide camera (1/3200 rad).
    return `<figure><img src="${name}" width="${Math.round((layout.width * layout.pitchMm * 3200) / d)}"><figcaption>${d / 1000} m</figcaption></figure>`;
  });
  writeFileSync(join(argument, "target.html"), `<!doctype html><title>Calibration target</title><style>body{background:#222;color:#ccc;font:14px sans-serif}</style>${figures.join("")}\n`);
} else if (command === "viewer" && argument && rest.length === 2) {
  mkdirSync(argument, { recursive: true });
  const [width, height] = rest[0].split("x").map(Number), dpr = Number(rest[1]), pitchMm = displayPitch(width, height, 27);
  for (const [distanceMm, revision] of [[1500, 1], [3000, 2]]) {
    const layout = layoutTarget({ width, height, pitchMm, scale: "display", distanceMm, revision }), name = `target-${width}x${height}@${dpr}-${distanceMm}`;
    writeFileSync(join(argument, `${name}.json`), JSON.stringify(compact(layout)));
    // TeleCanvas: an SVG over the whole viewport whose viewBox makes one unit a millimetre from its centre.
    writeFileSync(join(argument, `${name}.html`), `<!doctype html><body style="margin:0;background:#000"><script>
const scale = ${1 / (pitchMm * dpr)}, svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
svg.setAttribute("width", "100vw"); svg.setAttribute("height", "100vh"); svg.style = "position:fixed;top:0;left:0";
document.body.append(svg);
const box = svg.getBoundingClientRect(), w = box.width / scale, h = box.height / scale;
svg.setAttribute("viewBox", [-w / 2, -h / 2, w, h].join(" "));
svg.innerHTML = ${JSON.stringify(targetSvg(layout, { unitPerPx: 1 / (dpr / (pitchMm * dpr)) }))};
</script>`);
  }
} else if (command === "layout" && argument) {
  process.stdout.write(JSON.stringify(compact(layoutTarget(JSON.parse(argument)))));
} else {
  console.error("usage: target-pattern.mjs fixture | preview DIR | layout JSON | viewer DIR WIDTHxHEIGHT DPR");
  process.exit(2);
}
