// spec: docs/spec/application/windows.md#bridge
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { WindowClass } from "@lib/windows";
import { bridgeInvokes, bridgeListens, bridgeSends } from "../electron/bridge";
import { mayCall, mayHear, WINDOW_METHODS } from "../electron/bridge-access";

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
const METHODS = Object.keys({ ...bridgeInvokes, ...bridgeSends, ...bridgeListens });

function resolveImport(from: string, spec: string): string | undefined {
  const alias = /^@(lib|modules|src)?\//.exec(spec);
  const base = alias ? path.join(APP, alias[1] ?? "src", spec.slice(alias[0].length))
    : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : undefined;
  return base && [base, `${base}.ts`, `${base}.vue`, base.replace(/\.js$/, ".ts"), `${base}/index.ts`]
    .find((file) => /\.(ts|vue)$/.test(file) && existsSync(file) && statSync(file).isFile());
}

/** Bridge methods named in what a window's root imports. */
function used(kind: WindowClass): Set<string> {
  const files = new Set<string>(), queue = ROOTS[kind].map((file) => path.join(APP, file)), found = new Set<string>();
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (files.has(file) || NOT_FOLLOWED[kind]?.test(file)) continue;
    files.add(file);
    const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const method of METHODS) if (new RegExp(`\\.${method}\\b`).test(text)) found.add(method);
    for (const [, clause, spec] of text.matchAll(/(?:^|\n)\s*(?:import|export)\s(?!type)([^;"']*?from\s*)?["']([^"']+)["']/g)) void clause, queue.push(...[resolveImport(file, spec!)].filter((f) => f !== undefined));
    for (const [, spec] of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)(?!\.)/g)) queue.push(...[resolveImport(file, spec!)].filter((f) => f !== undefined));
  }
  return found;
}
/** The shared store client names these for the Settings window; no other window reaches them. */
const STORE_ADMIN = ["clearStore", "listStore"];
/** A bare title bar does not show these. */
const BARE = WINDOW_METHODS.connector.slice(1, 7) as readonly string[];

describe("a window can call only what its own UI needs", () => {
  it.each(Object.keys(WINDOW_METHODS) as WindowClass[])("%s has exactly the methods its interface names", (kind) => {
    const named = used(kind);
    if (kind !== "config") for (const method of STORE_ADMIN) named.delete(method);
    if (kind === "telecanvas") for (const method of BARE) named.delete(method);
    expect([...WINDOW_METHODS[kind]].sort()).toEqual([...named].sort());
  });

  it("leaves the listener, code access and stored documents to one window each", () => {
    const holders = (channel: string) => (Object.keys(WINDOW_METHODS) as WindowClass[]).filter((kind) => mayCall(kind, channel));
    for (const channel of ["agent:enable", "agent:disable", "agent:copy-connection", "connector:apply", "connector:invoke", "connector:redial"])
      expect(holders(channel), channel).toEqual(["connector"]);
    for (const channel of ["store:clear", "store:trash", "store:list"]) expect(holders(channel), channel).toEqual(["config"]);
    expect(holders("viewer:spawn")).toEqual(["viewer"]);
    expect(mayCall(undefined, "store:read")).toBe(false);
    expect(mayHear("telecanvas", "agent:status")).toBe(false);
  });
});
