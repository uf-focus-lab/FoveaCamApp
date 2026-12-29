#!/usr/bin/env node
// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Process-boundary gate (npm run check:boundaries). Enforces four invariants, the
// first three as TRANSITIVE import walks — a shallow grep of `app/orchestrator/` misses the
// exact case this exists for: a session importing `@lib/config`, which imports
// Vue, pulling all of Vue into the utility process (fixed by @lib/config-schema).
//
//   1. Orchestrator zero-Vue  — nothing reachable from the orchestrator entry
//      (`app/orchestrator/index.ts`) or any module `session.ts` may RUNTIME-
//      import `vue` (a devDependency — it would bundle into the utilityProcess).
//      See architecture/processes.md.
//   2. Renderer zero-core     — nothing reachable from a renderer file (every
//      `.vue` + `app/src/**`) may RUNTIME-import `core` (the native addon).
//      `import type` is fine (type-only erases). There are no exceptions.
//   3. One ring reader       — of all that a renderer window or its workers
//      reach, only the frame surface's worker may load a native module, and it
//      loads the ring reader the preload names. Nothing there imports the
//      orchestrator or a node builtin, by any spelling, or makes a worker itself.
//   4. One app shape         — an app under `app/modules/` is made by the kit
//      (`defineRigApp`), never by the session factories below it.
//      See docs/spec/orchestration/orchestrator-runtime.md#rig-app.
//
// Zero dependencies, plain Node. Exits non-zero (and prints each violation with
// the import chain that reaches it) on any breach.

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(import.meta.url), "../..");
const APP = join(REPO, "app");

const ALIASES = {
  "@lib": join(APP, "lib"),
  "@orchestrator": join(APP, "orchestrator"),
  "@modules": join(APP, "modules"),
  "@src": join(APP, "src"),
  "@": join(APP, "src"),
};


// --- fs helpers -------------------------------------------------------------

/** Recursively list files under `dir` matching one of `exts`. */
function walkDir(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkDir(p, exts, out);
    else if (exts.some((e) => p.endsWith(e))) out.push(p);
  }
  return out;
}

// --- import extraction ------------------------------------------------------

/** The specifier of a dynamic import that is not a literal. */
const COMPUTED = "import(expression)";

/** One import edge: the raw specifier + whether it is type-only (erased). */
function extractImports(file) {
  let src = readFileSync(file, "utf8");
  // Drop comments so an example/import in prose never counts.
  src = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\n)\s*\/\/[^\n]*/g, "$1");
  const edges = [];
  // `import …/export … from "spec"` (multi-line clause tolerated, non-greedy).
  const re =
    /(?:^|\n)\s*(?:import|export)\b([\s\S]*?)\bfrom\s*["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(src))) {
    const clause = m[1].trim();
    edges.push({ spec: m[2], typeOnly: isTypeOnly(clause) });
  }
  // Side-effect imports: `import "spec"` (always runtime).
  const re2 = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  while ((m = re2.exec(src))) edges.push({ spec: m[1], typeOnly: false });
  // `import("spec")` and `import(expression)`, which no walk can follow; not the
  // type forms `typeof import("spec")` and `import("spec").Name`.
  const re3 = /(\btypeof\s+)?\bimport\s*\(\s*(?:["'`]([^"'`$]+)["'`]\s*,?\s*\)(\s*\.\s*[A-Z])?)?/g;
  while ((m = re3.exec(src))) if (!m[1] && !m[3]) edges.push({ spec: m[2] ?? COMPUTED, typeOnly: false });
  return edges;
}

/** A clause is type-only when it is `type …`, or a brace group whose every
 *  binding is `type X` (e.g. `{ type A, type B }`). */
function isTypeOnly(clause) {
  if (/^type\b/.test(clause)) return true;
  const brace = clause.match(/^\{([\s\S]*)\}$/);
  if (brace) {
    const parts = brace[1].split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length && parts.every((p) => /^type\b/.test(p))) return true;
  }
  return false;
}

// --- specifier resolution ---------------------------------------------------

/** Resolve an import specifier to an absolute in-repo file, or null when it is
 *  external (npm / node builtin / `core` / `vue`). */
function resolveSpec(specifier, importer) {
  const spec = specifier.replace(/\?.*$/, ""); // a `?worker` import is a file too
  let base = null;
  if (spec.startsWith(".")) base = resolve(dirname(importer), spec);
  else
    for (const [alias, target] of Object.entries(ALIASES))
      if (spec === alias || spec.startsWith(alias + "/")) {
        base = target + spec.slice(alias.length);
        break;
      }
  if (base === null) return null; // external
  return resolveFile(base);
}

/** Try the extension/index candidates the bundler would (imports carry `.js`
 *  extensions for `.ts`/`.vue` sources). */
function resolveFile(base) {
  const cands = [];
  const push = (p) => cands.push(p);
  if (/\.(ts|tsx|vue|mjs|js)$/.test(base)) {
    push(base);
    push(base.replace(/\.js$/, ".ts"));
    push(base.replace(/\.js$/, ".tsx"));
    push(base.replace(/\.js$/, ".vue"));
  } else {
    push(base + ".ts", base + ".tsx", base + ".vue", base + ".mjs");
    push(join(base, "index.ts"), join(base, "index.vue"), join(base, "index.tsx"));
  }
  for (const p of cands) if (existsSync(p) && statSync(p).isFile()) return p;
  return null;
}

// --- the transitive walk ----------------------------------------------------

/**
 * BFS the runtime-import graph from `roots`. `hit(spec)` decides if a raw
 * specifier is a forbidden LEAF (e.g. `vue`, `core`). Returns violations as
 * `{ file, spec, chain }`.
 */
function scan(roots, hit, visit = () => {}) {
  const seen = new Set();
  const violations = [];
  const queue = roots.map((f) => ({ file: f, chain: [f] }));
  while (queue.length) {
    const { file, chain } = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    visit(file, chain);
    for (const { spec, typeOnly } of extractImports(file)) {
      if (typeOnly) continue; // type-only imports erase — never cross at runtime
      const next = resolveSpec(spec, file);
      if (hit(spec, next)) {
        violations.push({ file, spec, chain });
        continue;
      }
      if (next && !seen.has(next)) queue.push({ file: next, chain: [...chain, next] });
    }
  }
  return violations;
}

const rel = (p) => p.replace(REPO + "/", "");

function report(title, violations) {
  if (!violations.length) {
    console.log(`  ok  ${title}`);
    return false;
  }
  console.log(`FAIL  ${title} — ${violations.length} violation(s):`);
  for (const v of violations) {
    console.log(`      ${rel(v.file)} imports "${v.spec}"`);
    if (v.chain.length > 1) console.log(`        via ${v.chain.map(rel).join("\n         → ")}`);
  }
  return true;
}

// --- gate 1: orchestrator zero-Vue -----------------------------------------

const orchestratorRoots = [
  join(APP, "orchestrator", "index.ts"),
  ...walkDir(join(APP, "modules"), ["/session.ts"]),
].filter(existsSync);

const vueViolations = scan(
  orchestratorRoots,
  (spec) => spec === "vue" || spec.startsWith("vue/"),
);

// --- gate 2: renderer zero-core --------------------------------------------

// `src/viewer` also holds the viewer's utility process; its page is reached from the .vue files.
const VIEWER = join(APP, "src", "viewer") + sep;
const rendererRoots = [
  ...walkDir(join(APP, "src"), [".ts", ".tsx", ".vue"]).filter((file) => file.endsWith(".vue") || !file.startsWith(VIEWER)),
  ...walkDir(join(APP, "modules"), [".vue"]),
];

// `core/types` is a pure `.d.ts` (shared type aliases — TypedArray, Stream, …)
// with NO runtime module: importing it never loads the native addon, so it is
// type-only in substance even in value-import form. Every OTHER `core`/`core/*`
// subpath IS the addon and is forbidden at renderer runtime.
const coreViolations = scan(
  rendererRoots,
  (spec) => (spec === "core" || spec.startsWith("core/")) && spec !== "core/types",
);

// --- gate 3: one ring reader ------------------------------------------------

const RING_READER = join(APP, "lib", "surface", "surface.worker.ts");
const loaders = [];
const ORCHESTRATOR = join(APP, "orchestrator") + sep;
const NODE = new Set([...builtinModules, "electron"]);
const processViolations = scan(
  [...rendererRoots, ...walkDir(join(APP, "lib", "surface"), [".ts"])],
  (spec, file) => spec === COMPUTED || spec.startsWith("@orchestrator/") || file?.startsWith(ORCHESTRATOR)
    || spec.startsWith("node:") || NODE.has(spec.split("/")[0]),
  (file, chain) => {
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    if (file !== RING_READER && /\brequire\s*\(|\bprocess\.dlopen\b/.test(code)) loaders.push({ file, spec: "require()", chain });
    if (/\bnew\s+(?:Shared)?Worker\s*\(|\?worker&inline/.test(code)) loaders.push({ file, spec: "new Worker()", chain });
  },
);

// --- gate 4: one app shape ---------------------------------------------------

const factoryViolations = walkDir(join(APP, "modules"), [".ts", ".vue"]).flatMap((file) => {
  const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  return [...new Set(code.match(/\bdefine(?:Resource)?Session\b/g))].map((spec) => ({ file, spec, chain: [file] }));
});

// --- verdict ----------------------------------------------------------------

console.log("Process-boundary gates:");
const failed =
  report("orchestrator zero-Vue", vueViolations) |
  report("renderer zero-core (type-only OK)", coreViolations) |
  report("renderer loads nothing native but the ring reader", [...processViolations, ...loaders]) |
  report("apps are made by the kit", factoryViolations);

if (failed) {
  console.error("\nBoundary gate FAILED — see violations above.");
  process.exit(1);
}
console.log("\nAll process-boundary gates pass.");
