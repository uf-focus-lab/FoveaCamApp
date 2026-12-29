// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// An app over the L/C/R triple. `open` runs one visit: it takes what it needs in its own
// order, closing undoes that in reverse, and a failed opening may be run again.
// spec: docs/spec/orchestration/orchestrator-runtime.md#rig-app

import { ConnectorError, type Caller } from "@lib/connector/types";
import type { Contract } from "@lib/orchestrator/protocol";
import type { ProgressMonitor } from "@lib/orchestrator/progress";
import { pathsOf } from "@lib/orchestrator/state-patch";
import type { CalibratedTriple } from "./calibration.js";
import { report } from "./diagnostics.js";
import { ownGraph, type OwnedGraph } from "./graph.js";
import { useMotionLease, type MotionSession, type MotionSessionOptions } from "./motion-session.js";
import { defineResourceSession, type ResourceScope } from "./resource-session.js";
import { callerOf, type CommandContext, type ServerSession, type SessionDefinition } from "./runtime.js";
import { captureAndRecord, openTriple, type captureRecordCommands, type Snapshot } from "./triple-app.js";

type Commands<C extends Contract> = SessionDefinition<C>["commands"];
type Watch<C extends Contract> = NonNullable<SessionDefinition<C>["watch"]>;
type StatePatch<C extends Contract> = Partial<ServerSession<C>["state"]>;
export type FileCommand = keyof ReturnType<typeof captureRecordCommands>;
type KitFiles<C extends Contract> = "captureShot" extends keyof Commands<C> ? FileCommand & keyof Commands<C> : never;

/** Captures and recordings. */
export interface RigFiles {
  /** The note of raw stacks. */
  note?: string;
  /** The center picture a capture keeps (default: the converted one). */
  center?(triple: Pick<CalibratedTriple, "leases" | "undistort">): string;
  /** What a capture keeps besides its pictures, such as the mirror poses; null refuses it. Raw stacks without it. */
  shot?: Snapshot;
}

/** What a visit may take. **Each call registers its own release, and closing undoes the calls in reverse.** */
export interface Rig<C extends Contract = any> {
  /** Ends with the visit; the visit's own cleanups go here. */
  readonly scope: ResourceScope;
  /** Leases the calibrated cameras. Null, with the reason told, without them, or once the visit ended. */
  cameras(): Promise<CalibratedTriple | null>;
  /** Takes state writes from here on, first those the opening missed. For an app that loads or
   *  derives state while it opens; others give the visit's `watch`. */
  watch(watch: Watch<C>): void;
  /** The visit's stream graph. */
  graph(): OwnedGraph;
  /** Leases both mirrors for these cameras. */
  mirrors(options: Omit<MotionSessionOptions, "owner" | "triple">): MotionSession;
  /** Lets the capture and recording commands work. Taken last, they finish before anything else goes. */
  files(options?: RigFiles): void;
  /** Shows `label` as the step of the opening now under way. */
  step(id: string): void;
  /** Runs `fn` every `ms` until the visit ends. */
  every(ms: number, fn: () => void): void;
}

export interface Visit<C extends Contract, Elsewhere extends PropertyKey = never> {
  /** All but the settings and, of an app with captures, the file commands: the kit serves those the visit does not. */
  commands: Omit<Commands<C>, Elsewhere | KitFiles<C>> & Partial<Pick<Commands<C>, KitFiles<C>>>;
  /** Unless `rig.watch` took them. */
  watch?: Watch<C>;
  /** Why the app must not be drained now, or null; asked until its last cleanup has run. */
  busy?(): string | null;
}
/** An app without `settings` infers `S` as all of `Settings<C>`: it serves every command. */
type VisitOf<C extends Contract, S> = Visit<C, NoInfer<Settings<C> extends S ? never : keyof S>>;

/** Commands that only write contract state. They work while the app opens too; the visit's
 *  `watch` applies what they wrote. */
type Settings<C extends Contract> = { [K in keyof Commands<C>]?: (arg: Parameters<Commands<C>[K]>[0], state: ServerSession<C>["state"]) => StatePatch<C> };

export interface RigApp<C extends Contract, S extends Settings<C>> {
  /** The app's own opening steps, after the cameras' and before `ready`. */
  steps?: readonly { id: string; label: string }[];
  settings?: S;
  /** Null: it did not open. After every await, look at `rig.scope.cancelled`: the cameras are let go
   *  while it still runs. */
  open(rig: Rig<C>, s: ServerSession<C>): VisitOf<C, S> | null | Promise<VisitOf<C, S> | null>;
  expose?: SessionDefinition<C>["expose"];
  moves?: SessionDefinition<C>["moves"];
}

/** The session as one visit sees it: once `ended`, what the visit still says is dropped, but a failure is reported.
 *  `saysReady`: the visit published `ready` itself. */
function visitSession<C extends Contract>(s: ServerSession<C>, ended: () => boolean, saysReady: () => void): ServerSession<C> {
  const late = new Map<string | symbol, (reason: string) => void>([
    ["telemetry", () => {}], ["setState", () => {}], ["fail", (reason) => report(s.name, reason)],
  ]);
  return new Proxy(s, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const instead = late.get(key);
      if (!instead) return value.bind(target);
      return (...args: [string & object]) => {
        if (ended()) return instead(...args);
        if (key === "telemetry" && "ready" in args[0]) saysReady();
        return value.apply(target, args);
      };
    },
    set: (target, key, value) => Reflect.set(target, key, value, target),
  });
}

export function defineRigApp<C extends Contract, const S extends Settings<C>>(
  name: string,
  contract: C,
  app: RigApp<C, S>,
): ServerSession<C> {
  type Handler = (arg: unknown, ctx?: unknown) => unknown;
  type Watchers = Record<string, ((value: unknown, key: string, by: Caller) => void) | undefined>;
  type AnyVisit = { commands: Record<string, Handler>; watch?: Watchers; busy?(): string | null };

  return defineResourceSession(name, contract, (s) => {
    let visit: AnyVisit | null = null;
    /** The visit until its last cleanup has run: it takes no call any more, but may still be busy. */
    let unfinished: AnyVisit | null = null;
    /** State written since the cameras were leased, which an opening past its first reads would miss. */
    const early = new Map<string, Caller>();
    /** Who takes state writes now. */
    let watching: Watchers | null = null;
    const files = "captureShot" in contract.commands ? captureAndRecord(name, s) : null;
    const closed = `${name} is not open`;
    const settings = app.settings as Record<string, (arg: unknown, state: unknown) => StatePatch<C>> | undefined;
    const fileCommands = files?.commands as Record<string, Handler> | undefined;

    const written = (value: unknown, key: string, by: Caller): void => {
      if (watching) watching[key]?.(value, key, by);
      else early.set(key, by);
    };
    const takeWrites = (watchers: Watchers, missed: Map<string, Caller>): void => {
      watching = watchers;
      for (const [key, by] of missed) written((s.state as Record<string, unknown>)[key], key, by);
      early.clear();
    };
    const handler = (command: string): Handler => {
      const setting = settings?.[command];
      if (setting) return async (arg, ctx) => {
        s.write(callerOf(ctx as CommandContext | undefined), Object.fromEntries(pathsOf(contract.state, setting(arg, s.state))));
      };
      return async (arg, ctx) => {
        const run = visit?.commands[command] ?? fileCommands?.[command];
        if (!run) throw new ConnectorError("not_ready", closed);
        return run(arg, ctx);
      };
    };

    /** The visit's calls on the rig; `leased` once they asked for cameras. `before`: written while no visit was open. */
    function rigOf(scope: ResourceScope, step: (id: string) => void, before: Map<string, Caller>) {
      let triple: CalibratedTriple | null | undefined;
      let graph: OwnedGraph | null = null;
      const leased = () => {
        if (!triple) throw new Error(`${name} has no cameras`);
        return triple;
      };
      const rig: Rig<C> = {
        scope, step,
        async cameras() {
          step("cameras");
          triple = await openTriple(scope, s);
          early.clear();
          return scope.cancelled ? null : triple;
        },
        watch(watch) {
          if (!scope.cancelled) takeWrites(watch as Watchers, new Map([...before, ...early]));
        },
        graph: () => graph ??= ownGraph(scope, name),
        mirrors: (options) => useMotionLease(scope, { ...options, owner: name, triple: leased() }),
        files({ note, center, shot } = {}) {
          if (!files) throw new Error(`${name} has no capture commands`);
          files.attach(scope, leased(), shot, { note, center });
        },
        every(ms, fn) {
          const timer = setInterval(fn, ms);
          scope.defer(() => clearInterval(timer));
        },
      };
      return { rig, missing: () => triple === null };
    }

    /** `complete`: with the cameras it asked for. */
    async function opening(scope: ResourceScope): Promise<{ opened: boolean; complete: boolean }> {
      const steps = [{ id: "cameras", label: "Leasing cameras" }, ...(app.steps ?? [])];
      /** Shown from the first step: an app that opens at once shows none. */
      let monitor: ProgressMonitor | null = null;
      let current = "", ended = false, told = false;
      // Taken first, so it runs last.
      scope.defer(() => {
        ended = true;
        unfinished = watching = null;
      });
      const before = new Map(early);
      early.clear();
      const { rig, missing } = rigOf(scope, (id) => {
        if (current) monitor?.done(current);
        (monitor ??= s.progressMonitor(steps)).start(current = id);
      }, before);
      const opened = await app.open(rig, visitSession(s, () => ended, () => { told = true; }));
      if (scope.cancelled || !opened) return { opened: false, complete: false }; // stays at its step
      visit = unfinished = opened as unknown as AnyVisit;
      // No call reaches a visit that is ending.
      scope.defer(() => {
        visit = watching = null;
      });
      if (!watching) takeWrites(unfinished.watch ?? {}, early);
      const complete = !missing();
      if ("ready" in contract.telemetry && !told) s.telemetry({ ready: complete } as never);
      (monitor as ProgressMonitor | null)?.complete();
      return { opened: true, complete };
    }

    return {
      async activate(scope) {
        let complete = false;
        try {
          const result = await opening(scope);
          ({ complete } = result);
          if (!result.opened) return false;
        } finally {
          if (!complete && !scope.cancelled) s.offerReopen();
        }
      },
      idle() {
        s.resetTelemetry();
      },
      commands: Object.fromEntries(Object.keys(contract.commands).map((command) => [command, handler(command)])) as Commands<C>,
      watch: Object.fromEntries(Object.keys(contract.state).map((key) =>
        [key, (value: unknown, _key: string, by: Caller) => written(value, key, by)])) as unknown as SessionDefinition<C>["watch"],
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
