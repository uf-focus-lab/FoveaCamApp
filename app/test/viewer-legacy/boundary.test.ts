// The legacy reader is one deletable folder: it depends only on itself and the
// shared record shape, and only source.ts depends on it.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const APP = resolve(__dirname, "../..");
const LEGACY = join(APP, "src/viewer/legacy");
const SHARED = join(APP, "src/viewer/motion-record.ts");
const ENTRY = join(APP, "src/viewer/source.ts");
const LEGACY_TESTS = join(APP, "test/viewer-legacy");
const ALIASES: [string, string][] = [
  ["@src/", join(APP, "src")],
  ["@lib/", join(APP, "lib")],
  ["@modules/", join(APP, "modules")],
  ["@orchestrator/", join(APP, "orchestrator")],
  ["@/", join(APP, "src")],
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    if (name === "node_modules" || name.startsWith(".")) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx|vue|mjs)$/.test(name) ? [path] : [];
  });
}

/** Every module specifier: static, side-effect, re-export, dynamic and
 *  `import("…")` type references. */
function specifiersIn(text: string): string[] {
  const source = text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
  const found: string[] = [];
  for (const pattern of [
    /\b(?:import|export)\b[^;"'`]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ]) for (const match of source.matchAll(pattern)) found.push(match[1]!);
  return found;
}

const specifiers = (path: string) => specifiersIn(readFileSync(path, "utf8"));

/** Absolute target without extension, or null for a package specifier. */
function target(spec: string, importer: string): string | null {
  let base: string | undefined;
  if (spec.startsWith(".")) base = resolve(dirname(importer), spec);
  else for (const [alias, dir] of ALIASES) if (spec.startsWith(alias)) base = join(dir, spec.slice(alias.length));
  return base === undefined ? null : base.replace(/\.(js|ts|tsx|vue|mjs)$/, "");
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);
const withoutExtension = (path: string) => path.replace(/\.ts$/, "");

describe("legacy recording folder", () => {
  it("imports only itself and the shared record shape", () => {
    const outside = files(LEGACY).flatMap(file => specifiers(file)
      .filter(spec => {
        const path = target(spec, file);
        return path === null || !(inside(path, LEGACY) || path === withoutExtension(SHARED));
      })
      .map(spec => `${relative(APP, file)} → ${spec}`));
    expect(outside).toEqual([]);
  });

  it("shares a record shape that imports nothing", () => {
    expect(specifiers(SHARED)).toEqual([]);
  });

  it("is imported by source.ts alone", () => {
    const importers = ["src", "lib", "modules", "orchestrator", "electron", "test"]
      .flatMap(dir => files(join(APP, dir)))
      .filter(file => !inside(file, LEGACY) && !inside(file, LEGACY_TESTS))
      .filter(file => specifiers(file).some(spec => {
        const path = target(spec, file);
        return path !== null && inside(path, LEGACY);
      }))
      .map(file => relative(APP, file));
    expect(importers).toEqual([relative(APP, ENTRY)]);
  });

  it("catches every import form", () => {
    const probe = [
      `import x from "a";`,
      `import type { Y } from "b";`,
      `import {\n  z,\n} from "c";`,
      `export * from "d";`,
      `export { w } from "e";`,
      `import "f";`,
      `const m = await import("g");`,
      `type T = import("h").T;`,
      `const r = require("i");`,
      `// import q from "commented";`,
      `/* import p from "block"; */`,
      `const url = "https://example.com"; const a = Array.from(list);`,
    ].join("\n");
    expect(specifiersIn(probe).toSorted()).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
  });
});
