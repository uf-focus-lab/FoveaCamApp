// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// An app over the L/C/R triple. `open` runs once per visit with the cameras leased, and
// everything the visit knows lives in it: closing the app ends the visit and its variables.
// spec: docs/spec/orchestration/orchestrator-runtime.md#rig-app

import { ConnectorError } from "@lib/connector/types";
import type { Contract } from "@lib/orchestrator/protocol";
import { pathsOf } from "@lib/orchestrator/state-patch";
import type { CalibratedTriple } from "./calibration.js";
import { report } from "./diagnostics.js";
import { ownGraph, type OwnedGraph } from "./graph.js";
import { defineResourceSession, type ResourceScope } from "./resource-session.js";
import { OPERATOR, type CommandContext, type ServerSession, type SessionDefinition } from "./runtime.js";
import { captureAndRecord, openTriple, type captureRecordCommands, type Snapshot } from "./triple-app.js";

type Commands<C extends Contract> = SessionDefinition<C>["commands"];
type StatePatch<C extends Contract> = Partial<ServerSession<C>["state"]>;
type RigTriple<Optional extends boolean> = Optional extends true ? CalibratedTriple | null : CalibratedTriple;
export type FileCommand = keyof ReturnType<typeof captureRecordCommands>;

/** Captures and recordings: the note of raw stacks, and the center picture a capture keeps (default: the converted one). */
export interface RigFiles {
  note?: string;
  center?(triple: Pick<CalibratedTriple, "leases" | "undistort">): string;
}

export interface Rig<Optional extends boolean = false> {
  /** Ends with the visit; its cleanups run in reverse, before the graph and the cameras go. */
  readonly scope: ResourceScope;
  readonly triple: RigTriple<Optional>;
  readonly graph: OwnedGraph;
  /** Shows `label` as the step of the opening now under way. */
  step(id: string): void;
  /** Runs `fn` every `ms` until the visit ends. */
  every(ms: number, fn: () => void): void;
}

export interface Visit<C extends Contract, Elsewhere extends PropertyKey> {
  commands: Omit<Commands<C>, Elsewhere>;
  watch?: SessionDefinition<C>["watch"];
  /** Why the app must not be drained now, or null; asked until its last cleanup has run. */
  busy?(): string | null;
  /** What a capture keeps besides its pictures, such as the mirror poses; null refuses it. Raw stacks without it.
   *  Only where the kit serves the file commands. */
  shot?: FileCommand extends Elsewhere ? Snapshot : never;
}
type VisitOf<C extends Contract, S, F> = Visit<C, NoInfer<keyof S | (F extends null ? never : FileCommand)>>;

/** Commands that only write contract state. They work with the app closed too; in a visit its
 *  `watch` applies what they wrote. */
type Settings<C extends Contract> = { [K in keyof Commands<C>]?: (arg: Parameters<Commands<C>[K]>[0], state: ServerSession<C>["state"]) => StatePatch<C> };

export interface RigApp<C extends Contract, S extends Settings<C>, F extends RigFiles | null, Optional extends boolean> {
  /** True: it opens without the cameras too, to say what is missing; `ready` stays false then. */
  camerasOptional?: Optional;
  /** The app's own opening steps, after the cameras' and before `ready`. */
  steps?: readonly { id: string; label: string }[];
  settings?: S;
  /** Not null: the kit serves the capture and recording commands. */
  files: F;
  /** Telemetry that outlives a visit; all other returns to its default. */
  keep?: readonly string[];
  /** After every await, look at `rig.scope.cancelled`: the cameras are let go while it still runs. */
  open(rig: Rig<Optional>, s: ServerSession<C>): VisitOf<C, S, F> | Promise<VisitOf<C, S, F>>;
  expose?: SessionDefinition<C>["expose"];
  moves?: SessionDefinition<C>["moves"];
}

/** The session as one visit sees it: once `ended`, what the visit still says is dropped, but a failure is reported. */
function visitSession<C extends Contract>(s: ServerSession<C>, ended: () => boolean): ServerSession<C> {
  const late = new Map<string | symbol, (reason: string) => void>([
    ["telemetry", () => {}], ["setState", () => {}], ["fail", (reason) => report(s.name, reason)],
  ]);
  return new Proxy(s, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const instead = late.get(key);
      return instead ? (...args: [string]) => ended() ? instead(...args) : value.apply(target, args) : value.bind(target);
    },
    set: (target, key, value) => Reflect.set(target, key, value, target),
  });
}

export function defineRigApp<C extends Contract, const S extends Settings<C>, F extends RigFiles | null, Optional extends boolean = false>(
  name: string,
  contract: C,
  app: RigApp<C, S, F, Optional>,
): ServerSession<C> {
  type Handler = (arg: unknown, ctx?: unknown) => unknown;
  type AnyVisit = { commands: Record<string, Handler>; watch?: Record<string, (value: unknown, key: string) => void>; busy?(): string | null; shot?: Snapshot };

  return defineResourceSession(name, contract, (s) => {
    let visit: AnyVisit | null = null;
    /** The visit until its last cleanup has run: it takes no call any more, but may still be busy. */
    let unfinished: AnyVisit | null = null;
    /** State written while the visit opens. */
    const unseen = new Set<string>();
    const files = app.files && captureAndRecord(name, s, app.files.note, app.files.center);
    const closed = `${name} is not open`;
    const settings = app.settings as Record<string, (arg: unknown, state: unknown) => StatePatch<C>> | undefined;
    const fileCommands = files?.commands as Record<string, Handler> | undefined;

    const written = (value: unknown, key: string): void => {
      if (visit) visit.watch?.[key]?.(value, key);
      else unseen.add(key);
    };
    const handler = (command: string): Handler => {
      const setting = settings?.[command];
      if (setting) return async (arg, ctx) => {
        const by = (ctx as CommandContext | undefined)?.channel ? OPERATOR : "peer";
        s.accept(by, Object.fromEntries(pathsOf(contract.state, setting(arg, s.state))));
      };
      const file = fileCommands?.[command];
      if (file) return file;
      return async (arg, ctx) => {
        const run = visit?.commands[command];
        if (!run) throw new ConnectorError("not_ready", closed);
        return run(arg, ctx);
      };
    };

    /** False without cameras. */
    async function opening(scope: ResourceScope): Promise<boolean> {
      const monitor = s.progressMonitor([{ id: "cameras", label: "Leasing cameras" }, ...(app.steps ?? [])]);
      let current = "cameras", ended = false;
      monitor.start(current);
      // Taken first, so it runs last.
      scope.defer(() => {
        ended = true;
        unfinished = null;
      });
      const triple = await openTriple(scope, s);
      if (scope.cancelled || !triple && !app.camerasOptional) return false; // stays at "Leasing cameras"; acquireTriple says why
      unseen.clear();
      const opened = await app.open({
        scope,
        triple: triple as RigTriple<Optional>,
        graph: ownGraph(scope, name),
        step(id) {
          monitor.done(current);
          monitor.start(current = id);
        },
        every(ms, fn) {
          const timer = setInterval(fn, ms);
          scope.defer(() => clearInterval(timer));
        },
      }, visitSession(s, () => ended));
      if (scope.cancelled) return false;
      visit = unfinished = opened as unknown as AnyVisit;
      // No call reaches a visit that is ending; its files finish first.
      if (triple) files?.attach(scope, triple, visit.shot);
      scope.defer(() => {
        visit = null;
      });
      for (const key of unseen) written((s.state as Record<string, unknown>)[key], key);
      s.telemetry({ ready: !!triple } as never);
      monitor.done(current);
      monitor.complete();
      return !!triple;
    }

    return {
      async activate(scope) {
        let complete = false;
        try {
          complete = await opening(scope);
        } finally {
          if (!complete && !scope.cancelled) s.offerReopen();
        }
      },
      idle() {
        const keep = new Set<string>(app.keep);
        s.resetTelemetry((Object.keys(contract.telemetry) as never[]).filter((key) => !keep.has(key)));
      },
      commands: Object.fromEntries(Object.keys(contract.commands).map((command) => [command, handler(command)])) as Commands<C>,
      watch: Object.fromEntries(Object.keys(contract.state).map((key) =>
        [key, (value: unknown) => written(value, key)])) as unknown as SessionDefinition<C>["watch"],
      busy: () => files?.busy() ?? unfinished?.busy?.() ?? null,
      expose: app.expose && ((state, telemetry) => {
        const list = app.expose!(state, telemetry);
        if (visit) return list;
        return Object.fromEntries(Object.entries(list).map(([command, unavailable]) =>
          [command, settings?.[command] || fileCommands?.[command] ? unavailable : unavailable === null ? `${closed}.` : unavailable])) as typeof list;
      }),
      moves: app.moves,
    };
  });
}
