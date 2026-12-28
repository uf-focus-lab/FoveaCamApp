// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Resource-scoped session lifecycle: each opening gets a `ResourceScope` owning
// the cleanups registered during `activate`, drained LIFO on idle. Enforces ordered
// async drain (idle() resolves only after every cleanup ran) and stale-async safety
// (a cancelled opening releases everything it acquires; another try of a failed
// one waits for its drain). Built on the session-resources primitives.
// spec: docs/spec/orchestration/orchestrator-runtime.md#resource-session

import { defineSession, type ServerSession, type SessionDefinition } from "./runtime.js";
import type { Contract } from "@lib/orchestrator/protocol";
import type { Disposer } from "./session-resources.js";
import { report } from "./diagnostics.js";
import { releaseMotionLeases } from "./motion-node.js";

/** One opening's resource scope — see the module header. Passed to
 *  `activate`; the session registers every cleanup on it. */
export interface ResourceScope {
  /** True once the visit ended or this opening was given up. `activate` MUST bail after
   *  any `await` where this is true — the resources it would create are no longer wanted. */
  readonly cancelled: boolean;
  /** Aborted when the scope is cancelled; pass it to bounded waits
   *  (`retryUntil`, `acquireTriple`) so they stop early. */
  readonly signal: AbortSignal;
  /** Register a cleanup (sync or async); runs LIFO on drain. If the scope is
   *  already draining/cancelled, the cleanup runs immediately so a
   *  late-registered resource can't leak. */
  defer(cleanup: () => void | Promise<void>): void;
  /** DisposerBag-compatible sync alias — lets helpers like `bindDetections`
   *  register their unsubscribers straight onto the scope. */
  add(disposer: Disposer): Disposer;
  push(...disposers: Disposer[]): void;
  /** Acquire a resource and auto-register its release. Returns null (and
   *  releases immediately) if the scope was cancelled during
   *  acquisition, so the caller can bail without leaking the resource. */
  use<T>(
    acquire: () => T | Promise<T>,
    release: (r: T) => void | Promise<void>,
  ): Promise<T | null>;
}

/** A scope a session opens itself, for resources that live shorter than its activation. */
export function openScope(name: string): OwnedScope {
  return new Scope(name);
}

export interface OwnedScope extends ResourceScope {
  /** Supersedes the scope: `signal` aborts, a pending `use` releases what it gets. */
  cancel(): void;
  /** Runs every cleanup, LIFO, awaiting async ones. */
  drain(): Promise<void>;
}

class Scope implements OwnedScope {
  private readonly cleanups: Array<() => void | Promise<void>> = [];
  private readonly late: Promise<void>[] = [];
  private readonly controller = new AbortController();
  private draining = false;

  constructor(private readonly name: string) {}

  get cancelled(): boolean {
    return this.draining || this.controller.signal.aborted;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  cancel(): void {
    this.controller.abort();
  }

  defer(cleanup: () => void | Promise<void>): void {
    if (this.cancelled) {
      this.late.push(Promise.resolve().then(() => this.run(cleanup)));
      return;
    }
    this.cleanups.push(cleanup);
  }

  add(disposer: Disposer): Disposer {
    this.defer(disposer);
    return disposer;
  }

  push(...disposers: Disposer[]): void {
    for (const d of disposers) this.defer(d);
  }

  async use<T>(
    acquire: () => T | Promise<T>,
    release: (r: T) => void | Promise<void>,
  ): Promise<T | null> {
    const r = await acquire();
    if (this.cancelled) {
      await release(r);
      return null;
    }
    this.defer(() => release(r));
    return r;
  }

  /** Run every registered cleanup, LIFO, awaiting async ones. Idempotent — a
   *  second call (e.g. the trailing self-drain of a cancelled activate after
   *  idle already drained) is a no-op. Once draining, further `defer`s run
   *  immediately (see `cancelled`), so the cleanup list can't grow here. */
  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    for (const c of this.cleanups.splice(0).reverse()) await this.run(c);
  }

  /** Resolves once every cleanup deferred after cancellation has finished. */
  async settled(): Promise<void> {
    while (this.late.length) await Promise.all(this.late.splice(0));
  }

  private async run(cleanup: () => void | Promise<void>): Promise<void> {
    try {
      await cleanup();
    } catch (e) {
      report(this.name, `cleanup: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** Declarative shape for a resource-scoped session — like `SessionDefinition`
 *  but `activate` receives the scope and `idle` is just optional post-drain
 *  work (the scope drain is automatic). */
export interface ResourceSessionDefinition<C extends Contract> {
  /** (Re)start session-owned resources. Register every cleanup on `scope`.
   *  Bail after any `await` where `scope.cancelled` is true. False: it did not
   *  open, and what it held is let go. */
  activate(scope: ResourceScope, s: ServerSession<C>): void | false | Promise<void | false>;
  /** Optional work AFTER the scope has fully drained (e.g. `resetTelemetry`).
   *  Leases/loops are already released by the time this runs; any motion lease
   *  the session's name still holds is released by owner before it. */
  idle?(s: ServerSession<C>): void | Promise<void>;
  busy?(): string | null;
  commands: SessionDefinition<C>["commands"];
  expose?: SessionDefinition<C>["expose"];
  moves?: SessionDefinition<C>["moves"];
  admit?: SessionDefinition<C>["admit"];
  watch?: SessionDefinition<C>["watch"];
}

export function defineResourceSession<C extends Contract>(
  name: string,
  contract: C,
  build: (s: ServerSession<C>) => ResourceSessionDefinition<C>,
): ServerSession<C> {
  return defineSession(name, contract, (s) => {
    const def = build(s);
    let scope: Scope | null = null;
    /** The opening under way, which the drain waits for: it may still be acquiring. */
    let running: Promise<void> = Promise.resolve();

    async function open(sc: Scope, before: Promise<void>): Promise<void> {
      await before; // a failed opening lets go before the next try
      if (sc.cancelled) return;
      // What a failed opening held is let go at once, not when the window closes.
      // An ended visit's `idle` does it, in its order: the mirrors go after the files.
      const letGo = async () => {
        if (sc.cancelled) return;
        await sc.drain();
        await releaseMotionLeases(name);
      };
      try {
        if (await def.activate(sc, s) === false) await letGo();
      } catch (e) {
        // A cancelled opening's failure is moot.
        if (!sc.cancelled) s.fail(`activate: ${e instanceof Error ? e.message : String(e)}`);
        await letGo();
      }
      if (sc.cancelled) await sc.drain();
      await sc.settled();
    }

    function activate(): Promise<void> {
      return running = open(scope = new Scope(name), s.drained());
    }

    async function idle(): Promise<void> {
      const sc = scope, opening = running;
      scope = null;
      sc?.cancel();
      try {
        await sc?.drain();
        await opening;
      } finally {
        await releaseMotionLeases(name);
      }
      await def.idle?.(s);
    }

    return {
      commands: def.commands,
      admit: def.admit,
      watch: def.watch,
      activate,
      idle,
      busy: def.busy,
      expose: def.expose,
      moves: def.moves,
    };
  });
}
