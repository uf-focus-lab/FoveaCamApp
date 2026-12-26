// The session table against what each window's own source calls.
// spec: docs/spec/application/windows.md#session-access
import { describe, expect, it, vi } from "vitest";
import { controller, system } from "@lib/orchestrator/contracts";
import { pipes } from "@lib/orchestrator/pipe-contract";
import { APP_REGISTRY, type WindowClass } from "@lib/windows";
import { mayAct, permitFor, SESSION_ACCESS } from "@orchestrator/session-access";
import { report } from "@orchestrator/diagnostics";
import { windowSources } from "./window-sources";

vi.mock("@orchestrator/diagnostics", async (orig) => ({
  ...(await orig<typeof import("@orchestrator/diagnostics")>()),
  report: vi.fn(),
}));

/** Named in shared code that runs only in the app window. */
const APP_ONLY = ["quickCapture", "observeGain", "observeStereo"];
const SHARED = { controller, pipes, system };

/** Every command a window's source names; `perfSnapshot` is the shortcut every window has. */
function called(kind: WindowClass): Set<string> {
  const names = new Set(["perfSnapshot"]);
  for (const text of windowSources(kind).values()) {
    for (const [, name] of text.matchAll(/\.call\(\s*(?:[^"()]*\? )?"(\w+)"/g)) names.add(name!);
    for (const [, name] of text.matchAll(/\bbindField\([^"]*"(\w+)"/g)) names.add(name!);
  }
  return names;
}
/** The client library names the pipe calls in every window; these show no pipe. */
const NO_PIPES: WindowClass[] = ["profiler", "config"];

describe("the session table is what each window's UI calls", () => {
  it.each(["debug", "projection", "profiler", "config"] as const)("%s", (kind) => {
    const names = called(kind);
    for (const name of APP_ONLY) names.delete(name);
    if (NO_PIPES.includes(kind)) for (const name of Object.keys(pipes.commands)) names.delete(name);
    const allowed = Object.values(SESSION_ACCESS[kind]!).flatMap(({ commands }) => commands ?? []);
    expect([...allowed].sort()).toEqual([...names].sort());
  });

  it("app: every command of its own session, and of the shared ones what its source calls", () => {
    const names = called("app"), table = SESSION_ACCESS.app!;
    expect(table.ownApp!.commands).toBe("all");
    for (const [session, contract] of Object.entries(SHARED)) {
      const used = Object.keys(contract.commands).filter((name) => names.has(name));
      expect([...table[session]!.commands as string[]].sort(), session).toEqual(used.sort());
    }
  });

  it("only the app and the profiler activate a session", () => {
    for (const kind of ["debug", "projection", "config"] as const)
      for (const session of ["mirror-link", "controller", "pipes", "system"])
        expect(mayAct({ class: kind, app: "mirror-link" }, session, "activate"), `${kind} ${session}`).toBe(false);
    expect(mayAct({ class: "profiler" }, "system", "activate")).toBe(true);
    expect(mayAct({ class: "profiler" }, "controller", "activate")).toBe(false);
  });

  it("an app reaches its own session and no other app's", () => {
    for (const [app, { session }] of Object.entries(APP_REGISTRY)) {
      if (!session) continue;
      const caller = { class: "app", app } as const;
      expect(mayAct(caller, session, "activate"), app).toBe(true);
      expect(mayAct(caller, session, { write: "any" }), app).toBe(true);
      const other = session === "mirror-link" ? "manual-control" : "mirror-link";
      expect(mayAct(caller, other, { command: "startScan" }), app).toBe(false);
      expect(mayAct(caller, "controller", { command: "formatStore" }), app).toBe(false);
    }
  });

  it("gives windows without a row, and unknown callers, nothing", () => {
    for (const kind of ["welcome", "viewer", "connector", "telecanvas"] as const)
      expect(mayAct({ class: kind }, "pipes", { command: "connectPipe" }), kind).toBe(false);
    expect(mayAct(null, "pipes", { command: "connectPipe" })).toBe(false);
    // The table's own word for "the app's session" is not a session.
    expect(mayAct({ class: "app" }, "ownApp", { command: "x" })).toBe(false);
    expect(mayAct({ class: "app", app: "playground" }, "constructor", { command: "x" })).toBe(false);
  });

  it("names the refusal, and reports it once per window class and command", () => {
    const permit = permitFor({ class: "projection" });
    for (let i = 0; i < 3; i++)
      expect(() => permit("controller", { command: "setBias" })).toThrow(expect.objectContaining({
        code: "not_permitted", message: "The projection window may not call controller.setBias.",
      }));
    expect(report).toHaveBeenCalledTimes(1);
  });
});
