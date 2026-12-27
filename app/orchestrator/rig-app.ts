// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// An app over the L/C/R triple. `open` runs once per visit with the cameras leased, and
// everything the visit knows lives in it: closing the app ends the visit and its variables.
// spec: docs/spec/orchestration/orchestrator-runtime.md#rig-app

import type { Contract } from "@lib/orchestrator/protocol";
import type { CalibratedTriple } from "./calibration.js";
import { ownGraph, type OwnedGraph } from "./graph.js";
import { defineResourceSession, type ResourceScope } from "./resource-session.js";
import type { ServerSession, SessionDefinition } from "./runtime.js";
import { captureAndRecord, openTriple, type captureRecordCommands } from "./triple-app.js";

type Commands<C extends Contract> = SessionDefinition<C>["commands"];
type StatePatch<C extends Contract> = Partial<ServerSession<C>["state"]>;
type FileCommand = keyof ReturnType<typeof captureRecordCommands>;

export interface Rig {
  /** Ends with the visit; its cleanups run in reverse, before the graph and the cameras go. */
  readonly scope: ResourceScope;
  readonly triple: CalibratedTriple;
  readonly graph: OwnedGraph;
  /** Shows `label` as the step of the opening now under way. */
  step(id: string): void;
  /** Runs `fn` every `ms` until the visit ends. */
  every(ms: number, fn: () => void): void;
}

export interface Visit<C extends Contract, Elsewhere extends PropertyKey> {
  commands: Omit<Commands<C>, Elsewhere>;
  watch?: SessionDefinition<C>["watch"];
  /** Why the app must not be drained now, or null. */
  busy?(): string | null;
}

/** Commands that only write contract state. They work with the app closed too; in a visit its
 *  `watch` applies what they wrote. */
type Settings<C extends Contract> = { [K in keyof Commands<C>]?: (arg: Parameters<Commands<C>[K]>[0]) => StatePatch<C> };

export interface RigApp<C extends Contract, S extends Settings<C>, F extends string | null> {
  /** The app's own opening steps, after the cameras' and before `ready`. */
  steps?: readonly { id: string; label: string }[];
  settings?: S;
  /** The note of its raw stacks: the kit then serves the capture and recording commands. */
  files: F;
  /** Telemetry that outlives a visit; all other returns to its default. */
  keep?: readonly string[];
  open(rig: Rig, s: ServerSession<C>): Visit<C, NoInfer<keyof S | (F extends string ? FileCommand : never)>>
    | Promise<Visit<C, NoInfer<keyof S | (F extends string ? FileCommand : never)>>>;
  expose?: SessionDefinition<C>["expose"];
  moves?: SessionDefinition<C>["moves"];
}

export function defineRigApp<C extends Contract, const S extends Settings<C>, F extends string | null>(
  name: string,
  contract: C,
  app: RigApp<C, S, F>,
): ServerSession<C> {
  type Handler = (arg: unknown, ctx?: unknown) => unknown;
  type AnyVisit = { commands: Record<string, Handler>; watch?: Record<string, (value: unknown, key: string) => void>; busy?(): string | null };

  return defineResourceSession(name, contract, (s) => {
    let visit: AnyVisit | null = null;
    const files = app.files === null ? null : captureAndRecord(name, s, app.files);

    const write = (patch: StatePatch<C>): void => {
      for (const [key, value] of Object.entries(patch)) {
        s.setState(key as never, value as never);
        visit?.watch?.[key]?.(value, key);
      }
    };
    const handler = (command: string): Handler => {
      const setting = (app.settings as Record<string, (arg: unknown) => StatePatch<C>> | undefined)?.[command];
      if (setting) return async (arg) => write(setting(arg));
      const file = (files?.commands as Record<string, Handler> | undefined)?.[command];
      if (file) return file;
      return async (arg, ctx) => {
        const run = visit?.commands[command];
        if (!run) throw new Error(`${name} is not open`);
        return run(arg, ctx);
      };
    };

    return {
      async activate(scope) {
        const monitor = s.progressMonitor([{ id: "cameras", label: "Leasing cameras" }, ...(app.steps ?? [])]);
        let current = "cameras";
        monitor.start(current);
        const triple = await openTriple(scope, s);
        if (!triple) return; // stays at "Leasing cameras"; acquireTriple says why
        const opened = await app.open({
          scope,
          triple,
          graph: ownGraph(scope, name),
          step(id) {
            monitor.done(current);
            monitor.start(current = id);
          },
          every(ms, fn) {
            const timer = setInterval(fn, ms);
            scope.defer(() => clearInterval(timer));
          },
        }, s);
        if (scope.cancelled) return;
        visit = opened as unknown as AnyVisit;
        // No call reaches a visit that is ending; its files finish first.
        files?.attach(scope, triple);
        scope.defer(() => {
          visit = null;
        });
        s.telemetry({ ready: true } as never);
        monitor.done(current);
        monitor.complete();
      },
      idle() {
        const keep = new Set<string>(app.keep);
        s.resetTelemetry((Object.keys(contract.telemetry) as never[]).filter((key) => !keep.has(key)));
      },
      commands: Object.fromEntries(Object.keys(contract.commands).map((command) => [command, handler(command)])) as Commands<C>,
      watch: Object.fromEntries(Object.keys(contract.state).map((key) =>
        [key, (value: unknown) => visit?.watch?.[key]?.(value, key)])) as unknown as SessionDefinition<C>["watch"],
      busy: () => files?.busy() ?? visit?.busy?.() ?? null,
      expose: app.expose,
      moves: app.moves,
    };
  });
}
