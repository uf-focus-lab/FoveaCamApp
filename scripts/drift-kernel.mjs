// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Runs the app's tile-match kernel, sample builder and drift solver on recorded
// frames: `drift-selfcal.py kernel` pipes one job in and reads the answer back.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const app = new URL("../app/", import.meta.url);
registerHooks({
  resolve(id, context, next) {
    const alias = /^@(lib|modules|orchestrator)\/(.*)$/.exec(id);
    if (!alias && !(id.startsWith(".") && context.parentURL?.startsWith(app.href))) return next(id, context);
    const url = alias ? new URL(`${alias[1]}/${alias[2]}`, app) : new URL(id, context.parentURL);
    const ts = [url.href.replace(/\.js$/, ".ts"), `${url.href}.ts`].find(u => u.endsWith(".ts") && existsSync(fileURLToPath(u)));
    return next(ts ?? url.href, context);
  },
});
const load = path => import(new URL(path, app).href);
const { resize } = await import("core/Vision");
const { makeMat } = await load("lib/mat.ts");
const { createTileMatchKernel } = await load("orchestrator/tile-match-kernel.ts");
const { WIDE_SCALE } = await load("lib/tile-match.ts");
const { inverseDepthOf, located, lookWindow, samplesOf, TILE_NOISE } = await load("modules/calibrate-drift/self-calibrate-plan.ts");
const { solveDrift } = await load("lib/drift-solve.ts");

const EYES = ["L", "R"], NO_DRIFT = { L: null, R: null };
const { captures, rig } = JSON.parse(readFileSync(0, "utf8"));
const { size, focal, center, zoom, baseline } = rig;

/** What a scale node hands the kernel. */
async function frameOf(path, to) {
  const mat = makeMat(new Uint8Array(readFileSync(path)), [size.height, size.width], 4);
  return { mat: await resize(mat, to, 0, 0, to.width < size.width ? "AREA" : "LINEAR"), seq: 1, originX: 0, originY: 0 };
}

const answers = [];
for (const [pose, { files, angle, homography }] of captures.entries()) {
  const view = {
    toDirection: p => ({ x: (p.x - center.x) / focal.x, y: (p.y - center.y) / focal.y }),
    toPixel: d => ({ x: d.x * focal.x + center.x, y: d.y * focal.y + center.y }),
    homography: eye => homography[eye], foveaSize: { L: size, R: size }, focal, zoom,
  };
  const wide = await frameOf(files.wide, { width: size.width * WIDE_SCALE, height: size.height * WIDE_SCALE });
  const fovea = {}, kernels = {}, ms = {};
  for (const eye of EYES) {
    const scale = WIDE_SCALE / zoom[eye];
    fovea[eye] = await frameOf(files[eye], { width: Math.round(size.width * scale), height: Math.round(size.height * scale) });
    kernels[eye] = createTileMatchKernel({ kind: "tile-match", foveaSize: size, wideScale: WIDE_SCALE });
  }
  const match = async (inverseDepth, tiles) => {
    const out = {};
    for (const eye of EYES) {
      const look = lookWindow(eye, angle[eye], inverseDepth, baseline, NO_DRIFT, view);
      kernels[eye].setParams({ request: { epoch: 1, skip: 0, frames: 2, homography: homography[eye], look, tiles } });
      await kernels[eye].process({ wide, fovea: fovea[eye] });
      const start = performance.now();   // the wide view is prepared once per request
      out[eye] = (await kernels[eye].process({ fovea: fovea[eye] })).values;
      (ms[eye] ??= []).push(performance.now() - start);
    }
    return out;
  };
  const coarse = await match(null, false), found = EYES.every(eye => located(coarse[eye]));
  let fine = coarse, samples = [];
  if (found) {
    fine = await match(inverseDepthOf({ L: coarse.L.frame.at, R: coarse.R.frame.at }, angle, baseline, NO_DRIFT, view), true);
    samples = samplesOf(pose, { L: [fine.L], R: [fine.R] }, angle, view, null);
  }
  answers.push({ located: { L: located(coarse.L), R: located(coarse.R) }, frame: { L: fine.L.frame, R: fine.R.frame },
    tiles: { L: fine.L.tiles, R: fine.R.tiles }, samples, solution: solveDrift(samples, { baselineMm: baseline, noise: TILE_NOISE }), ms });
}
console.log(JSON.stringify(answers));
