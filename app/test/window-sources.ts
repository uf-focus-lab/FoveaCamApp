// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The source a window class can run: everything its root imports, without comments.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { WindowClass } from "@lib/windows";

const APP = path.resolve(__dirname, "..");
const ROOTS: Record<WindowClass, string[]> = {
  welcome: ["src/windows/WelcomeWindow.vue"],
  app: ["src/windows/AppWindow.vue", "src/windows/boot-entry.ts"],
  profiler: ["src/profiler/ProfilerWindow.vue"],
  projection: ["src/windows/ProjectionWindow.vue"],
  viewer: ["src/windows/ViewerWindow.vue"],
  debug: ["src/windows/DebugWindow.vue"],
  config: ["src/windows/ConfigWindow.vue"],
  telecanvas: ["src/windows/TeleCanvasWindow.vue"],
  connector: ["src/windows/ConnectorWindow.vue"],
};
/** Lists the apps for the launcher, or opens another window's root. */
const NOT_FOLLOWED: Partial<Record<WindowClass, RegExp>> = {
  welcome: /app-registry\.ts$/,
  app: /windows\/(Welcome|Projection|Viewer|Debug|Config|TeleCanvas|Connector)Window\.vue$|ProfilerWindow\.vue$/,
};
function resolveImport(from: string, spec: string): string | undefined {
  const alias = /^@(lib|modules|src)?\//.exec(spec);
  const base = alias ? path.join(APP, alias[1] ?? "src", spec.slice(alias[0].length))
    : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : undefined;
  return base && [base, `${base}.ts`, `${base}.vue`, base.replace(/\.js$/, ".ts"), `${base}/index.ts`]
    .find((file) => /\.(ts|vue)$/.test(file) && existsSync(file) && statSync(file).isFile());
}


export function windowSources(kind: WindowClass): Map<string, string> {
  const files = new Map<string, string>(), queue = ROOTS[kind].map((file) => path.join(APP, file));
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (files.has(file) || NOT_FOLLOWED[kind]?.test(file)) continue;
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    files.set(file, text);
    const specs = [
      ...text.matchAll(/(?:^|\n)\s*(?:import|export)\s(?!type)(?:[^;"']*?from\s*)?["']([^"']+)["']/g),
      ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)(?!\.)/g),
    ];
    for (const [, spec] of specs) {
      const next = resolveImport(file, spec!);
      if (next) queue.push(next);
    }
  }
  return files;
}
