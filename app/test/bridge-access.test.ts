// spec: docs/spec/application/windows.md#bridge
import { describe, expect, it } from "vitest";
import type { WindowClass } from "@lib/windows";
import { bridgeInvokes, bridgeListens, bridgeSends } from "../electron/bridge";
import { mayCall, mayHear, WINDOW_METHODS } from "../electron/bridge-access";
import { mayWriteDocument, writablePath } from "../electron/store-access";
import { windowSources } from "./window-sources";

const METHODS = Object.keys({ ...bridgeInvokes, ...bridgeSends, ...bridgeListens });

/** Bridge methods named in what a window's root imports. */
const used = (kind: WindowClass) => {
  const text = [...windowSources(kind).values()].join("\n");
  return new Set(METHODS.filter((method) => new RegExp(`\\.${method}\\b`).test(text)));
};
/** The shared store client names these for the Settings window; no other window reaches them. */
const STORE_ADMIN = ["clearStore", "listStore"];
/** A bare title bar does not show these. */
const BARE = WINDOW_METHODS.connector.slice(1, 9) as readonly string[];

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
    expect(holders("window:open-recording")).toEqual(["welcome"]);
    expect(mayCall(undefined, "store:read")).toBe(false);
    expect(mayHear("telecanvas", "agent:status")).toBe(false);
  });

  it("writes only the documents its own UI writes", () => {
    const writers = (...path: string[]) => (Object.keys(WINDOW_METHODS) as WindowClass[]).filter((kind) => mayWriteDocument(kind, path));
    expect(writers("config")).toEqual(["app", "viewer", "config"]);
    for (const path of [["ui", "cal-overlay"], ["triples", "abc"], ["calibrate-extrinsic", "abc"], ["calibrate-intrinsic", "abc"]])
      expect(writers(...path), path.join("/")).toEqual(["config"]);
    for (const path of [["schema"], ["connector"], ["mirror-dynamics", "abc"], ["triples"], ["triples", "abc", "d"], ["config", "x"], []])
      expect(writers(...path), path.join("/")).toEqual([]);
    expect(() => writablePath("projection", ["triples", "abc"])).toThrow("The projection window may not write triples/abc.");
    expect(() => writablePath(undefined, ["config"])).toThrow("may not write");
  });
});
