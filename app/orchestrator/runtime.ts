// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Server-side session runtime. A `ServerSession` owns the authoritative state
// for one contract, runs its command handlers and control loop, and broadcasts
// state / telemetry / frames to every attached client channel. The `Hub`
// multiplexes all sessions onto each renderer connection.

import type { RecordedChange } from "../../docs/schema/fovea.js";
import type { MessagePortMain } from "electron";
import {
  Channel,
  topic,
  type CommandsOf,
  type Contract,
  type Endpoint,
  type FrameMeta,
  type FramePayload,
  type FrameOf,
  type FrameTopicStats,
  type PatchRequest,
  type SessionSeed,
  type SessionStatus,
  type SessionSubscriptionPayload,
  type StateOf,
  type StatePatch,
  type StateWrite,
  type TelemetryOf,
} from "../lib/orchestrator/protocol.js";
import { namesOneValue, pathsOf, sameValue, valueAt, withValue, type PatchAnswer } from "../lib/orchestrator/state-patch.js";
import {
  pendingList,
  withStepState,
  type ProgressItem,
  type ProgressMonitor,
  type ProgressStep,
} from "../lib/orchestrator/progress.js";
import { ControlMeter } from "../lib/orchestrator/control-meter.js";
import { report, span, type ReportLevel, type Span } from "./diagnostics.js";
import type {
  FrameTransport,
  SessionFrameSource,
} from "./frame-transport.js";

import { agentContracts } from "@lib/agent/contracts";
import { APPS } from "@lib/windows";
import type { WindowCaller } from "../lib/orchestrator/instance-messages.js";
import { permitFor, permitted, type Permit } from "./session-access.js";
import { AgentError, type AgentContractMetadata } from "../lib/agent/types.js";
import { validateSchema } from "../lib/agent/schema.js";
import { errorLine } from "@lib/util/errors";
import { pendingCall } from "../lib/connector/endpoint.js";
import { ConnectorError, type CallContext, type Caller, type ConnectorCommand, type SessionConnectors } from "../lib/connector/types.js";
import { Claims } from "./claims.js";
import { CreditedDelivery, changedFields } from "./credited-stream.js";

/** `channel` is set for a renderer's call, `signal` and `progress` for a connector call. */
export type CommandContext = { channel?: Channel } & Partial<CallContext>;
type CommandHandler = (arg: any, ctx?: CommandContext) => any;

/** Every window acts for the one operator. */
export const OPERATOR: Caller = { kind: "operator", name: "operator" };
const AGENT: Caller = { kind: "agent", name: "Agent" };
/** Who called a command: a window, a connector peer, or the Agent, which has no context. */
export const callerOf = (ctx?: CommandContext): Caller =>
  ctx?.channel || ctx?.by?.kind === "operator" ? OPERATOR : !ctx || ctx.by?.kind === "agent" ? AGENT : ctx.by ?? { kind: "peer", name: "a peer" };
function needBase(base: unknown): asserts base is number {
  if (!Number.isInteger(base) || base as number < 0)
    throw new AgentError("invalid", "The patch of a peer or the Agent needs the revision it is based on, a whole number");
}
let undoes = false;
/** True while watchers put back what a refused patch had changed: nothing in it is a command. */
export const undoing = () => undoes;
/** Who set what no caller did. */
const BY_SESSION = "session";

/** What every session with claimable state offers peers beside its own commands. */
const STATE_COMMANDS: readonly ConnectorCommand[] = [
  {
    name: "patch", unavailable: null, description: "Set state by path; `base` is the revision you read it at",
    args: { type: "object", required: ["set", "base"], additionalProperties: false,
      properties: { set: { type: "object", additionalProperties: true }, base: { type: "number" } } },
  },
  {
    name: "claim", unavailable: null, open: true, description: "Alone set these state paths while this call runs",
    args: { type: "object", required: ["paths"], additionalProperties: false,
      properties: { paths: { type: "array", items: { type: "string" } } } },
  },
];
const MAX_CLAIMED_PATHS = 64;
interface StateChange<C extends Contract> { rev: number; paths: string[]; keys: string[]; previous: StateOf<C> }
const keysOf = (paths: string[]) => [...new Set(paths.map(path => path.split(".", 1)[0]!))];

/** Before main attaches the connector, no accessory exists. */
const NO_CONNECTORS: SessionConnectors = {
  invoke: (command) => Promise.reject(new ConnectorError("unknown_command", `No command ${command}.`)),
  request: (command) => pendingCall(() => NO_CONNECTORS.invoke(command)),
  peers: () => [],
  onPeers: () => () => {},
};

function mainEndpoint(port: MessagePortMain): Endpoint {
  return {
    // MessagePortMain.postMessage only transfers MessagePortMain objects — not
    // ArrayBuffers — so the transfer list is dropped here; frame buffers cross
    // to the renderer via structured clone (a copy). Passing the buffer in the
    // transfer list throws "Port at index 0 is not a valid port".
    post: (data) => port.postMessage(data),
    onMessage: (cb) => port.on("message", (e) => cb(e.data)),
    close: () => port.close(),
  };
}

type FrameTransportFactory = () => FrameTransport;

let frameTransportFactory: FrameTransportFactory = () => {
  throw new Error("No frame transport configured");
};

function reportThrow(scope: string, fn: () => void): void {
  try {
    fn();
  } catch (e) {
    report(scope, e instanceof Error ? e.message : String(e));
  }
}

function cloneDefault<T>(value: T): T {
  if (typeof structuredClone === "function") return structuredClone(value);
  if (Array.isArray(value)) return value.map((v) => cloneDefault(v)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, cloneDefault(v)]),
    ) as T;
  return value;
}

export function setFrameTransportFactory(factory: FrameTransportFactory): void {
  frameTransportFactory = factory;
}

export class ServerSession<C extends Contract> {
  private readonly streams = new Map<string, CreditedDelivery<Channel>>();
  get metadata(): AgentContractMetadata | null { return agentContracts()[this.name] ?? null; }
  private revision = 0;
  /** Who last set each path, and at which revision. */
  private readonly setBy = new Map<string, { rev: number; by: Caller }>();
  /** Whose call runs now, up to its first await; null: the session's own doing. */
  private acting: Caller | null = null;
  /** What watchers set is told after the change they answer to. */
  private untold: (() => void)[] | null = null;
  private readonly claims = new Claims((claims) => {
    this.statusSnapshot.claims = claims;
    this.broadcastStatus();
  });
  private readonly agentObservers = new Set<(event: unknown) => void>();
  private readonly originalCommands = new Map<string, CommandHandler>();
  private readonly patchRevisions = new Map<string, number>();
  private readonly patchedCommands = new Set<string>();
  /** Authoritative state, seeded from the contract defaults. */
  readonly state: StateOf<C>;
  private readonly telemetryDefaults: Record<string, any>;
  // Merged telemetry snapshot (patches applied on top of contract defaults) —
  // needed so a subscriber arriving after a one-shot publish (e.g. `ready`,
  // `list`, `connected`) still sees it, instead of waiting for the next patch
  // that may never come.
  private readonly telemetrySnapshot: Record<string, any>;
  // Current user-visible failure (e.g. a failed activation), seeded to
  // new subscribers like the telemetry snapshot so a failure that happened
  // before a window opened is still shown, not lost to stderr.
  private readonly statusSnapshot: SessionStatus = { error: null, progress: null, reopen: false };
  // Ownership token for the CURRENT progressMonitor — stale handles are inert.
  private activeMonitor: symbol | null = null;
  private readonly channels = new Set<Channel>(); // attached (command-capable)
  private readonly subscribers = new Set<Channel>(); // observers (state/telemetry/frames)
  private readonly activeSubscribers = new Set<Channel>(); // activation interest
  private readonly wireScopes = new Map<Channel, Map<number, boolean>>();
  /** Newest `edit` of each state key a channel has written. */
  private readonly edits = new WeakMap<Channel, Map<string, number>>();
  // Last payload per frame topic, so a one-shot resource (e.g. a capture
  // preview, published exactly once) still reaches a channel that only opens
  // its `frame(name)` ref *after* the publish — otherwise it's silently
  // dropped (no listener yet client-side, and the demand gate wouldn't even
  // attempt the send). Bounded by clearing on idle/dispose, not by topic
  // count — dynamic per-capture channel names would otherwise accumulate forever.
  private readonly frameCache = new Map<string, FramePayload>();
  // Timestamp of the most recent
  // activation (subscribers 0 -> 1), cleared once the first frame after it
  // publishes — measures "activate -> first frame" ("time to live stream")
  // generically for every session, without per-module instrumentation.
  private activatedAt: number | null = null;
  private readonly commands = new Map<string, CommandHandler>();
  /** Accessories this session may call. */
  connectors: SessionConnectors = NO_CONNECTORS;
  private exposeFn?: SessionDefinition<C>["expose"];
  private movingCommands: SessionDefinition<C>["moves"] = [];
  private readonly stateWatchers = new Set<(key: string, value: any) => void>();
  private frameTransport: FrameTransport | null = null;
  private activateFn?: () => void | Promise<void>;
  private openedFn?: (error: string | null) => void;
  private idleFn?: () => void | Promise<void>;
  private busyFn?: () => string | null;
  // Latest idle settlement (multi-window drain): an async `idle` (e.g. manual-control's
  // capture/recording drain) returns a promise; `drained()` awaits it so
  // "closed" can mean session-idle-drained, not merely window-destroyed.
  private lastIdle: Promise<void> = Promise.resolve();
  private opening: symbol | null = null;

  /** `Contract.hardware`. */
  readonly hardware: boolean;

  constructor(
    readonly name: string,
    private readonly contract: C,
  ) {
    this.hardware = contract.hardware === true;
    this.state = { ...contract.state } as StateOf<C>;
    this.telemetryDefaults = cloneDefault(contract.telemetry);
    this.telemetrySnapshot = cloneDefault(this.telemetryDefaults);
    for (const [key, codec] of Object.entries(contract.streams ?? {}))
      this.streams.set(key, new CreditedDelivery<Channel>(codec,
        (ch, id, wire) => ch.emit(topic.stream(name, key), { id, wire }),
        (message) => report(name, `${key}: ${message}`)));
    if (!contract.claimable) return;
    this.commands.set("patch", ({ set, base }: PatchRequest, ctx) => {
      const by = callerOf(ctx);
      if (by !== OPERATOR) needBase(base);
      return this.accept(by, set, base);
    });
    this.commands.set("claim", ({ paths }: { paths: string[] }, ctx) => this.claim(callerOf(ctx), paths, ctx));
  }

  /** Its first news is `{ rev, set }`: held, and what is in force to go on from.
   *  spec: docs/spec/orchestration/orchestrator-protocol.md#claims */
  private claim(by: Caller, paths: string[], { signal, progress }: CommandContext = {}): Promise<unknown> {
    if (by === OPERATOR || !signal || !progress) throw new AgentError("invalid", "Only a connected peer or the Agent claims");
    if (!paths.length || paths.length > MAX_CLAIMED_PATHS) throw new AgentError("invalid", `A claim names 1 to ${MAX_CLAIMED_PATHS} paths`);
    const wrong = paths.find(path => !this.contract.claimable!.includes(keysOf([path])[0]!) || !namesOneValue(this.contract.state, path));
    if (wrong !== undefined) throw new AgentError("invalid", `${wrong} is no single value a peer can claim`);
    return this.claims.hold(by, paths, { signal, progress },
      { rev: this.revision, set: Object.fromEntries(paths.map(path => [path, valueAt(this.state, path)])) });
  }

  /** Register a command handler (called when a client invokes it). The
   *  optional second arg carries the caller's context (compose validates
   *  the caller's authoritative windowId via `hub.windowIdOf(ctx.channel)`). */
  command<K extends keyof CommandsOf<C>>(
    name: K,
    handler: (
      arg: CommandsOf<C>[K]["arg"],
      ctx?: CommandContext,
    ) => CommandsOf<C>[K]["ret"] | Promise<CommandsOf<C>[K]["ret"]>,
  ): this {
    this.commands.set(String(name), handler);
    this.originalCommands.set(String(name), handler);
    return this;
  }

  /** React to a renderer changing an authoritative state field. */
  onState(fn: (key: string, value: any) => void): this {
    this.stateWatchers.add(fn);
    return this;
  }

  /** Called when the first renderer subscribes (resume/start resources). */
  onActivate(fn: () => void | Promise<void>): this {
    this.activateFn = fn;
    return this;
  }

  /** Told how each opening ended: null, or why it failed. One given up says nothing. */
  onOpened(fn: (error: string | null) => void): this {
    this.openedFn = fn;
    return this;
  }

  /** Called when the last renderer unsubscribes (release session resources).
   *  May return a promise — `drained()` awaits the latest one. */
  onIdle(fn: () => void | Promise<void>): this {
    this.idleFn = fn;
    return this;
  }

  /** Register the busy probe (drain refusal) — see `busyReason()`. */
  onBusyCheck(fn: () => string | null): this {
    this.busyFn = fn;
    return this;
  }

  /** Non-null = this session must not be force-drained right now (e.g.
   *  mid-capture/recording); the string is the user-facing reason. */
  busyReason(): string | null {
    return this.busyFn?.() ?? null;
  }

  /** Resolves once the most recent idle (if any) has fully settled — camera
   *  leases released, capture/recording drained. Resolved when never idled. */
  drained(): Promise<void> {
    return this.lastIdle;
  }

  /** Choose which commands the connector offers, and why one is unavailable. */
  onExpose(fn: SessionDefinition<C>["expose"]): this {
    this.exposeFn = fn;
    return this;
  }

  /** Mark commands that move hardware. */
  onMoves(names: SessionDefinition<C>["moves"]): this {
    this.movingCommands = names;
    return this;
  }

  /** What connector callers can invoke now; empty while the session is idle.
   *  spec: docs/spec/orchestration/connector.md#app-commands */
  commandList(): ConnectorCommand[] {
    if (!this.activeSubscribers.size) return [];
    const schemas = this.metadata?.commands ?? {};
    const exposed: Record<string, string | null | undefined> =
      this.exposeFn?.(this.state, this.telemetrySnapshot as TelemetryOf<C>) ?? {};
    const listed = Object.entries(exposed).flatMap(([name, unavailable]) => {
      const schema = schemas[name];
      if (!schema || unavailable === undefined) return [];
      return [{ name, description: schema.description, args: schema.argument, result: schema.result, unavailable,
        ...(this.movingCommands?.some(moving => moving === name) ? { moves: true } : {}) }];
    });
    return this.contract.claimable ? [...listed, ...STATE_COMMANDS] : listed;
  }

  private runIdle(): void {
    this.agentEmit({ kind: "idle" });
    // A teardown (last window closed, or a forced
    // drain / dispose) must never leave a stale progress overlay for the next
    // subscriber — clear it (and orphan any outstanding monitor handle) before
    // the module's own idle hook runs.
    this.activeMonitor = null;
    this.statusSnapshot.reopen = false;
    if (this.statusSnapshot.progress !== null) this.setProgress(null);
    this.opening = null;
    const r = this.idleFn?.();
    // Swallow (but log) idle failures — a rejected drain must not wedge
    // `drained()` awaiters or the switch path.
    if (r) this.lastIdle = Promise.resolve(r).catch((e) => report(this.name, `idle: ${e}`));
  }

  setState<K extends keyof StateOf<C>>(key: K, value: StateOf<C>[K]): void {
    const rev = ++this.revision;
    if (this.acting) for (const path of this.changed(String(key), value, this.state)) this.setBy.set(path, { rev, by: this.acting });
    this.state[key] = value;
    const by = this.acting?.name;
    const tell = () => {
      this.agentEmit({ kind: "state", revision: rev, by, key, value });
      for (const ch of this.subscribers) this.emitState(ch, String(key), value);
    };
    if (this.untold) this.untold.push(tell);
    else tell();
  }

  /** The paths of `key` at which `value` differs from what `previous` holds. */
  private changed(key: string, value: unknown, previous: StateOf<C>): string[] {
    return pathsOf(this.contract.state[key], value, key).flatMap(([path, now]) => sameValue(now, valueAt(previous, path)) ? [] : [path]);
  }

  /** Runs `fn` as `by`: state it sets counts as set by the caller. */
  private as<T>(by: Caller, fn: () => T): T {
    const outer = this.acting;
    this.acting = by;
    try {
      return fn();
    } finally {
      this.acting = outer;
    }
  }

  /** Runs `fn` as `by` and holds back what it sets until the returned call. */
  private heard(by: Caller, fn: () => void): () => void {
    const untold: (() => void)[] = this.untold = [];
    try {
      this.as(by, fn);
    } finally {
      this.untold = null;
    }
    return () => untold.forEach(tell => tell());
  }

  /** The one way in for what a caller sets. A peer's patch based on `base` is refused whole
   *  when one of its paths was set after that; the operator's never is.
   *  spec: docs/spec/orchestration/orchestrator-protocol.md#patch */
  accept(by: Caller, set: Record<string, unknown>, base?: number): PatchAnswer {
    if (!set || typeof set !== "object" || Array.isArray(set)) throw new AgentError("invalid", "A patch is an object of values by path");
    const paths = Object.keys(set);
    let next = this.state;
    for (const path of paths) {
      if (!namesOneValue(this.contract.state, path)) throw new AgentError("invalid", `${path} names no single value of ${this.name}`);
      next = withValue(next, path, set[path]);
    }
    for (const key of keysOf(paths)) {
      const field = this.metadata?.state[key];
      if (!field?.writable) {
        if (by === OPERATOR) continue;
        throw new AgentError("invalid", `${key} has no supported writable schema`);
      }
      const error = validateSchema(field.schema, next[key], key);
      if (error) throw new AgentError("invalid", error);
    }
    if (by !== OPERATOR && base !== undefined) this.refuseStale(paths, base);

    const change = this.take(by, next, paths);
    const ran: [key: string, fn: (key: string, value: any) => void][] = [];
    let refusal: { error: unknown } | null = null;
    const tell = this.heard(by, () => {
      try {
        for (const key of change.keys)
          for (const fn of this.stateWatchers) {
            fn(key, this.state[key]);
            ran.push([key, fn]);
          }
      } catch (error) {
        refusal = { error };
        this.undo(change, ran);
      }
    });
    if (!refusal) this.publish(by, change);
    tell();
    if (refusal) throw new AgentError("refused", `${paths.join(", ")}: ${errorLine((refusal as { error: unknown }).error)}`, 422);
    return { rev: change.rev, set: Object.fromEntries(change.paths.map(path => [path, valueAt(this.state, path)])) };
  }

  /** Puts the state back, and what the watchers that had run made of it. */
  private undo({ keys, previous }: StateChange<C>, ran: [key: string, fn: (key: string, value: any) => void][]): void {
    for (const key of keys) (this.state as any)[key] = previous[key];
    undoes = true;
    for (const [key, fn] of ran) reportThrow(`${this.name}.${key}`, () => fn(key, this.state[key]));
    undoes = false;
  }

  private refuseStale(paths: string[], base: number): void {
    if (base > this.revision) throw new AgentError("stale", `Revision ${base} is not of this session, which is at ${this.revision}`, 409);
    for (const path of paths) {
      const last = this.setBy.get(path);
      if (last && last.rev > base) throw new AgentError("stale", `${path} was set by ${last.by.kind === "peer" ? last.by.name : `the ${last.by.name}`} at revision ${last.rev}, after ${base}`, 409);
    }
  }

  /** Makes `next` the state, normalised and numbered; refused whole when it touches a path another caller claimed. */
  private take(by: Caller, next: StateOf<C>, named: string[]): StateChange<C> {
    const previous = { ...this.state };
    const state: StateOf<C> = this.contract.normalise?.(next, previous) ?? next;
    const changed = Object.keys(state).filter(key => state[key] !== previous[key]).flatMap(key => this.changed(key, state[key], previous));
    const paths = [...new Set([...named, ...changed])];
    this.claims.check(by, paths);
    const keys = keysOf(paths);
    for (const key of keys) (this.state as any)[key] = state[key];
    return { rev: ++this.revision, paths, keys, previous };
  }

  private publish(by: Caller, { rev, paths, keys }: StateChange<C>, shown?: { ch: Channel; key: string; value: unknown }): void {
    for (const path of paths) this.setBy.set(path, { rev, by });
    for (const key of keys) {
      const value = this.state[key];
      this.agentEmit({ kind: "state", revision: rev, by: by.name, key, value });
      for (const ch of this.subscribers)
        if (ch !== shown?.ch || key !== shown.key || value !== shown.value) this.emitState(ch, key, value);
    }
  }

  private statePatch(ch: Channel, key: string, value: unknown): StatePatch {
    const patch: StatePatch = { key, value };
    const edit = this.edits.get(ch)?.get(key);
    if (edit !== undefined) patch.edit = edit;
    return patch;
  }

  private emitState(ch: Channel, key: string, value: unknown): void {
    ch.emit(topic.state(this.name), this.statePatch(ch, key, value));
  }

  private seedFor(ch: Channel): SessionSeed {
    const telemetry = { ...this.telemetrySnapshot };
    for (const key of this.streams.keys()) delete telemetry[key];
    return {
      state: Object.entries(this.state).map(([key, value]) => this.statePatch(ch, key, value)),
      telemetry,
      status: { ...this.statusSnapshot },
    };
  }

  telemetry(patch: Partial<TelemetryOf<C>>): void {
    const plain: Record<string, unknown> = { ...patch };
    for (const [key, delivery] of this.streams) {
      if (!(key in plain)) continue;
      delivery.publish(changedFields(this.telemetrySnapshot[key], plain[key] as Record<string, unknown>));
      delete plain[key];
    }
    Object.assign(this.telemetrySnapshot, patch);
    this.agentEmit({ kind: "telemetry", patch });
    if (!Object.keys(plain).length) return;
    for (const ch of this.subscribers) ch.emit(topic.telemetry(this.name), plain);
  }

  /** Deliver each credited stream to a subscriber that holds it open. */
  private syncStreams(ch: Channel): void {
    for (const [key, delivery] of this.streams) {
      const wanted = this.subscribers.has(ch) && ch.hasFrameInterest(topic.stream(this.name, key));
      if (wanted && !delivery.has(ch)) delivery.subscribe(ch, this.telemetrySnapshot[key]);
      else if (!wanted && delivery.unsubscribe(ch)) this.resetStream(ch, key);
    }
  }

  private resetStream(ch: Channel, key: string): void {
    try { ch.emit(topic.streamReset(this.name, key), null); }
    catch { /* detached port */ }
  }

  /** Republish telemetry defaults declared on the contract. With `keys`, only
   *  those fields reset; without it, the whole contract telemetry shape resets.
   *  Values come from the contract defaults, not hand-written session mirrors. */
  resetTelemetry<K extends keyof TelemetryOf<C>>(keys?: readonly K[]): void {
    const patch: Partial<TelemetryOf<C>> = {};
    const names = keys?.map(String) ?? Object.keys(this.telemetryDefaults);
    for (const key of names) (patch as any)[key] = cloneDefault(this.telemetryDefaults[key]);
    this.telemetry(patch);
  }

  /** Report a user-visible session failure (e.g. a failed activation / camera
   *  contention) — logged locally AND pushed to every subscriber on the status
   *  channel, and seeded to future subscribers, so it's visible without
   *  watching the orchestrator console. */
  fail(reason: string): void {
    this.statusSnapshot.error = reason;
    report(this.name, reason);
    this.broadcastStatus();
  }

  /** Clear the current session error (a retry succeeded, or the UI dismissed
   *  it). No-op when already clear. */
  clearError(): void {
    if (this.statusSnapshot.error === null) return;
    this.statusSnapshot.error = null;
    this.broadcastStatus();
  }

  // Emit a COPY of the status snapshot — never the mutable snapshot itself, so
  // a later `fail`/`clearError` can't retro-alter an already-queued message.
  private broadcastStatus(): void {
    this.agentEmit({ kind: "status", status: cloneDefault(this.statusSnapshot) });
    for (const ch of this.subscribers)
      ch.emit(topic.status(this.name), { ...this.statusSnapshot });
  }

  /** Seed the current progress list into the snapshot and push it, or clear it
   *  (null). Rides the same status channel as `error`, so it's seeded to future
   *  subscribers too (a window opened mid-activation still sees the overlay). */
  private setProgress(progress: ProgressItem[] | null): void {
    this.statusSnapshot.progress = progress;
    this.broadcastStatus();
  }

  /**
   * Declare an ORCHESTRATOR SPIN-UP progress monitor:
   * a session names its activation steps UPFRONT, then transitions each one as
   * it works, so any subscribed window can render a progress overlay instead of
   * a blank screen while the graph builds. Declaring publishes the full pending
   * list immediately; `start`/`done` publish single transitions; `complete`
   * clears it (progress → null). A FAILURE path calls neither `done` nor
   * `complete`: the frozen list shows WHERE spin-up died (the error surfaces
   * separately via `fail()`). Idle teardown (`runIdle`) also clears progress —
   * a cancelled/superseded spin-up never leaves a stale overlay behind.
   */
  progressMonitor(steps: readonly ProgressStep[]): ProgressMonitor {
    // A superseded activation can hold its monitor past an await and fire a
    // late `start`/`done` AFTER idle teardown cleared the snapshot — or after
    // the replacing activation declared its own list. A stale handle must be
    // INERT (not merely detached), or it resurrects/clobbers the overlay:
    // only the CURRENT monitor may publish.
    const mine = Symbol("progress-monitor");
    this.activeMonitor = mine;
    let items = pendingList(steps);
    this.setProgress(items);
    const publish = (next: ProgressItem[] | null): void => {
      if (this.activeMonitor === mine) this.setProgress(next);
    };
    return {
      start: (id) => publish((items = withStepState(items, id, "active"))),
      done: (id) => publish((items = withStepState(items, id, "done"))),
      complete: () => publish(null),
    };
  }

  // `string & {}` allows dynamic channels (e.g. one per camera serial) while
  // keeping autocomplete for the contract's static frame names.
  //
  // Only send to subscribers that declared interest in *this* topic — a session
  // subscriber that never opened `frame(name)` for it shouldn't pay the
  // structured-clone + backpressure-gate cost for a topic it never reads.
  frame(
    name: FrameOf<C> | (string & {}),
    source: SessionFrameSource,
    meta?: FrameMeta,
  ): void {
    const t = topic.frame(this.name, String(name));
    const payload = this.getFrameTransport().write(t, source, meta);
    this.frameCache.set(t, payload); // last-payload cache, replayed on late interest
    if (this.activatedAt !== null) {
      span(`session.${this.name}.timeToFirstFrame`, performance.now() - this.activatedAt);
      this.activatedAt = null;
    }
    for (const ch of this.subscribers) if (ch.hasFrameInterest(t)) ch.sendFrame(t, payload);
  }

  // Sessions gating an EXPENSIVE producer (the template-match diagnostic
  // heatmap) on real demand need the aggregate per-topic interest the demand
  // machinery already tracks per channel. Coarse change notifications —
  // listeners re-derive via
  // `frameInterested` (interest is only ever gained per channel and lost by
  // channel departure, so "something changed" is enough signal).
  private readonly frameInterestListeners = new Set<() => void>();

  /** Whether ANY current subscriber declared interest in the named frame. */
  frameInterested(name: FrameOf<C> | (string & {})): boolean {
    const t = topic.frame(this.name, String(name));
    for (const ch of this.subscribers) if (ch.hasFrameInterest(t)) return true;
    return false;
  }

  /** Fires when the interest set MAY have changed (a channel declared a new
   *  frame interest, or a subscriber departed). Returns an unsubscribe. */
  onFrameInterestChange(cb: () => void): () => void {
    this.frameInterestListeners.add(cb);
    return () => this.frameInterestListeners.delete(cb);
  }

  private notifyFrameInterestChange(): void {
    for (const cb of this.frameInterestListeners) cb();
  }

  /** Passive authoritative agent access. No subscription or activation occurs. */
  agentSnapshot(): unknown {
    return cloneDefault({ name: this.name, revision: this.revision, state: this.state,
      telemetry: this.telemetrySnapshot, status: this.statusSnapshot,
      active: this.activeSubscribers.size > 0,
      commands: [...this.commands.keys()], frames: [...this.frameCache.keys()] });
  }

  observeAgent(fn: (event: unknown) => void): () => void {
    this.agentObservers.add(fn); return () => this.agentObservers.delete(fn);
  }

  get stateRevision(): number { return this.revision; }

  /** The revision at which a caller last set a value at or under `path`; 0: never. */
  lastSet(path: string): number {
    return Math.max(0, ...[...this.setBy].flatMap(([at, { rev }]) => at === path || at.startsWith(`${path}.`) ? [rev] : []));
  }

  /** Tells the whole state now, then every change, except what the session's loops find, until
   *  the returned function runs. */
  followState(fn: (change: Omit<RecordedChange, "atSteadyNs">) => void): () => void {
    fn({ rev: this.revision, set: { ...this.state } });
    return this.observeAgent((event) => {
      const { kind, revision: rev, by, key, value } = event as { kind: string; revision: number; by?: string; key: string; value: unknown };
      if (kind !== "state" || !by && this.contract.found?.includes(key)) return;
      fn({ rev, by: by ?? BY_SESSION, set: { [key]: value } });
    });
  }

  /** The loop is over: what it found is set from now on. */
  keepFound(): void {
    for (const key of this.contract.found ?? [])
      this.agentEmit({ kind: "state", revision: ++this.revision, by: BY_SESSION, key, value: this.state[key] });
  }

  private agentEmit(event: unknown): void {
    for (const fn of this.agentObservers) { try { fn(event); } catch { /* observer cannot break producer */ } }
  }

  /** The snapshot after the patch; its `revision` is the base of the caller's next one.
   *  An object given whole stands for each of its values. */
  agentPatchState(set: Record<string, unknown>, base?: unknown): unknown {
    needBase(base);
    const single = Object.entries(set ?? {}).flatMap(([path, value]) => pathsOf(valueAt(this.contract.state, path), value, path));
    const answer = this.accept(AGENT, Object.fromEntries(single), base);
    return { ...this.agentSnapshot() as object, set: answer.set };
  }

  /** A trusted Agent call; reaches every command, offered or not. */
  agentCommand(name: string, argument: unknown): unknown {
    const command = this.metadata?.commands[name];
    if (!command) throw new AgentError("unknown_command", `Unknown command ${name}`, 404);
    const mismatch = validateSchema(command.argument, argument);
    if (mismatch) throw new AgentError("invalid_argument", mismatch);
    return this.invokeCommand(name, argument);
  }

  invokeCommand(name: string, argument: unknown, context?: CommandContext): unknown {
    const handler = this.commands.get(name);
    if (!handler) throw new AgentError("unknown_command", `Unknown command ${name}`, 404);
    return this.as(callerOf(context), () => handler(argument, context));
  }

  agentPatchCommand(name: string, handler: CommandHandler | null, expected?: number): unknown {
    if (!this.originalCommands.has(name)) throw new AgentError("unknown_command", `Unknown command ${name}`, 404);
    const current = this.patchRevisions.get(name) ?? 0;
    if (expected !== undefined && expected !== current) throw new AgentError("revision_conflict", `Current patch revision ${current}`, 409);
    this.commands.set(name, handler ?? this.originalCommands.get(name)!);
    if (handler) this.patchedCommands.add(name); else this.patchedCommands.delete(name);
    this.patchRevisions.set(name, current + 1);
    const result = { session: this.name, command: name, revision: current + 1, patched: !!handler };
    this.agentEmit({ kind: "patch", ...result }); return result;
  }

  agentPatches(): unknown[] {
    return [...this.patchedCommands].map(command => ({ session: this.name, command, revision: this.patchRevisions.get(command) }));
  }

  agentCleanup(): void {
    for (const command of [...this.patchedCommands]) this.agentPatchCommand(command, null);
  }

  /** Wire one client connection to this session (commands + state writes). The hub
   *  passes the window's `permit`; without one the caller is this process. */
  attach(ch: Channel, permit?: Permit): void {
    this.channels.add(ch);
    for (const [key, delivery] of this.streams)
      ch.on(topic.streamAck(this.name, key), ({ id, reseed }: { id: number; reseed?: true }) =>
        delivery.acknowledge(ch, id, !!reseed));
    for (const cname of this.commands.keys())
      ch.handle(topic.command(this.name, cname), (arg: unknown) => {
        permit?.(this.name, { command: cname });
        return this.invokeCommand(cname, arg, { channel: ch });
      });
    // Replay a cached last-payload to a channel that declares interest
    // in a frame topic *after* it was already published — see `frame()`.
    // Every session attached to `ch` gets this callback; a lookup miss for a
    // topic another session owns is just a harmless no-op.
    ch.onFrameInterest((t, interested) => {
      const cached = interested && this.frameCache.get(t);
      if (cached) ch.sendFrame(t, cached);
      if (this.streams.size) this.syncStreams(ch);
      this.notifyFrameInterestChange(); // demand-gated producers re-derive
    });
    // setState is a fire-and-forget event from the client (the value echoes
    // back via the `state` topic), so listen with `on`, not `handle`.
    ch.on(topic.setState(this.name), ({ key, value, edit }: StateWrite) => {
      if (!Object.hasOwn(this.state, key)) {
        report(this.name, `setState: unknown key ${String(key)}`);
        return;
      }
      if (!permitted(permit, this.name, { write: String(key) })) return;
      if (edit !== undefined) {
        let seen = this.edits.get(ch);
        if (!seen) this.edits.set(ch, seen = new Map());
        seen.set(key, edit);
      }
      let change: StateChange<C>;
      try {
        change = this.take(OPERATOR, { ...this.state, [key]: value }, [key]);
      } catch (error) {
        report(this.name, errorLine(error));
        return this.emitState(ch, key, this.state[key]);
      }
      const tell = this.heard(OPERATOR, () => {
        for (const changed of change.keys)
          for (const fn of this.stateWatchers) reportThrow(`${this.name}.${changed}`, () => fn(changed, this.state[changed]));
      });
      // The writer already shows its value, and an echo of it could arrive after its next edit.
      this.publish(OPERATOR, change, { ch, key, value });
      tell();
    });
    ch.handle(topic.patch(this.name), ({ set, base }: PatchRequest) => {
      permit?.(this.name, { write: Object.keys(set ?? {}).join(", ") });
      return this.accept(OPERATOR, set, base);
    });
    ch.handle(topic.takeOver(this.name), ({ paths }: { paths: string[] }) => {
      permit?.(this.name, { write: paths.join(", ") });
      const taken = this.claims.held(paths);
      if (!taken.length) return;
      const rev = ++this.revision;
      for (const path of taken) this.setBy.set(path, { rev, by: OPERATOR }); // a patch under way is stale
      this.claims.takeOver(taken);
    });
  }

  detach(ch: Channel): void {
    this.channels.delete(ch);
    this.wireScopes.delete(ch);
    this.unsubscribe(ch);
  }

  /** A renderer began observing this session: seed it and optionally activate.
   *  A subscriber with a `scope` is seeded there, so the channel's other views see
   *  no repeat; one without is seeded on the live topics when its channel is new. */
  subscribe(ch: Channel, options: { passive?: boolean; scope?: number } = {}): void {
    const { scope } = options;
    const added = !this.subscribers.has(ch);
    this.subscribers.add(ch);
    if (scope !== undefined) {
      ch.emit(topic.seed(this.name, scope), this.seedFor(ch));
    } else if (added) {
      const { state, telemetry, status } = this.seedFor(ch);
      for (const patch of state) ch.emit(topic.state(this.name), patch);
      ch.emit(topic.telemetry(this.name), telemetry);
      ch.emit(topic.status(this.name), status);
    }
    if (added) this.syncStreams(ch);
    if (options.passive || this.activeSubscribers.has(ch)) return;
    const wasIdle = this.activeSubscribers.size === 0;
    this.activeSubscribers.add(ch);
    if (wasIdle) this.open();
  }

  private open(): void {
    this.activatedAt = performance.now();
    // Fresh activation attempt clears any stale failure; a failing
    // `activate()` re-sets it via `fail()`. Gives retry-on-reactivate.
    this.clearError();
    this.agentEmit({ kind: "active" });
    const opening = this.opening = Symbol("opening");
    void Promise.resolve(this.activateFn?.()).then(() => {
      if (this.opening === opening) this.openedFn?.(this.statusSnapshot.error);
    });
  }

  /** The opening failed: a window may ask for it again. */
  offerReopen(): void {
    this.statusSnapshot.reopen = true;
    this.broadcastStatus();
  }

  /** Runs a failed opening again; the windows keep their subscriptions. */
  reopen(): void {
    if (!this.statusSnapshot.reopen || !this.activeSubscribers.size) return;
    this.runIdle();
    this.open();
  }

  subscribeScope(ch: Channel, passive: boolean, scope?: number): void {
    let scopes = this.wireScopes.get(ch);
    if (!scopes) this.wireScopes.set(ch, scopes = new Map());
    scopes.set(scope ?? (passive ? -1 : -2), passive);
    this.subscribe(ch, { passive, scope });
  }

  unsubscribeScope(ch: Channel, passive: boolean, scope?: number): void {
    const scopes = this.wireScopes.get(ch);
    if (!scopes || !scopes.delete(scope ?? (passive ? -1 : -2))) return;
    if (!scopes.size) {
      this.wireScopes.delete(ch);
      this.unsubscribe(ch, { passive });
    } else if (!passive && [...scopes.values()].every(p => p)) {
      this.unsubscribe(ch, { keepPassive: true });
    }
  }

  /** A renderer stopped observing; release resources when active interest ends. */
  unsubscribe(ch: Channel, options: { passive?: boolean; keepPassive?: boolean } = {}): void {
    if (options.passive && this.activeSubscribers.has(ch)) return;
    const wasActive = this.activeSubscribers.delete(ch);
    const wasSubscriber = !options.keepPassive && this.subscribers.delete(ch);
    if (wasSubscriber) this.syncStreams(ch);
    if (wasSubscriber) this.notifyFrameInterestChange(); // interest may have shrunk
    if (wasActive && this.activeSubscribers.size === 0) {
      this.runIdle();
      this.clearFrameCache(); // bound memory — stale previews from this activation are gone anyway
    }
  }

  private clearFrameCache(): void {
    this.frameCache.clear();
    this.frameTransport?.close();
    this.frameTransport = null;
  }

  private getFrameTransport(): FrameTransport {
    return (this.frameTransport ??= frameTransportFactory());
  }

  /**
   * Force-idle regardless of the active count (window drain, camera handoff).
   * Active interest is cleared so a later subscribe re-fires `activateFn`;
   * passive observers and agent observers stay attached.
   */
  releaseResources(): void {
    const wasActive = this.activeSubscribers.size > 0;
    this.activeSubscribers.clear();
    if (wasActive) this.runIdle();
    this.clearFrameCache();
  }

  /** Process end: release resources, revert agent patches, drop every subscriber. */
  dispose(): void {
    this.agentCleanup();
    this.releaseResources();
    this.subscribers.clear();
    for (const channel of this.channels) this.syncStreams(channel);
    this.wireScopes.clear();
  }
}

function parseSubscriptionPayload(
  payload: SessionSubscriptionPayload,
): { name: string; passive: boolean; scope?: number } {
  if (typeof payload === "string") return { name: payload, passive: false };
  const scope = typeof payload.scope === "number" && Number.isSafeInteger(payload.scope) && payload.scope > 0
    ? payload.scope : undefined;
  return { name: payload.name, passive: payload.passive === true, scope };
}

/**
 * Declarative session shape checked against the contract: `commands` must
 * implement every command the contract declares (missing/mistyped = compile
 * error — no more stringly-dispatched `session.command("name", fn)` calls),
 * and `watch` is typed per state key instead of a manually-`switch`ed
 * `(key, value)` callback. `build` receives the already-constructed
 * `ServerSession` so handlers can close over `s.state`/`s.telemetry`/`s.frame`/
 * `s.fail` — the same object `defineSession` returns.
 */
export interface SessionDefinition<C extends Contract> {
  /** First renderer subscribed — (re)start session-owned resources. A promise ends with the opening. */
  activate?(): void | Promise<void>;
  /** Last renderer unsubscribed — release session-owned resources. Return a
   *  promise when the release is async (capture/recording drain) so the
   *  multi-window drain path can await settlement via `drained()`. */
  idle?(): void | Promise<void>;
  /** Optional busy probe for the drain path: return a user-facing reason
   *  (e.g. "capture in progress") to refuse a force-drain, or null. */
  busy?(): string | null;
  commands: {
    [K in keyof CommandsOf<C>]: (
      arg: CommandsOf<C>[K]["arg"],
      ctx?: CommandContext,
    ) => CommandsOf<C>[K]["ret"] | Promise<CommandsOf<C>[K]["ret"]>;
  };
  /** Connector availability per command: null = callable, a string = why not,
   *  a missing key = not offered. Read only `state` and `telemetry`: a change to
   *  either is what refreshes it. Omit to offer nothing. Never list a command that
   *  erases, writes a store, or takes a file path. */
  expose?(
    state: StateOf<C>,
    telemetry: TelemetryOf<C>,
  ): Partial<Record<keyof CommandsOf<C> & string, string | null>>;
  /** Commands that move hardware; a connector UI asks before it runs one. */
  moves?: readonly (keyof CommandsOf<C> & string)[];
  /** Per-key reaction to a renderer changing authoritative state. */
  watch?: {
    [K in keyof StateOf<C>]?: (value: StateOf<C>[K], key: K) => void;
  };
}

export function defineSession<C extends Contract>(
  name: string,
  contract: C,
  build: (s: ServerSession<C>) => SessionDefinition<C>,
): ServerSession<C> {
  const session = new ServerSession(name, contract);
  const def = build(session);
  for (const key of Object.keys(def.commands) as (keyof CommandsOf<C>)[])
    session.command(key, def.commands[key]);
  if (def.watch) {
    const watch = def.watch;
    session.onState((key, value) => (watch as any)[key]?.(value, key));
  }
  if (def.activate) session.onActivate(def.activate);
  if (def.idle) session.onIdle(def.idle);
  if (def.busy) session.onBusyCheck(def.busy);
  if (def.expose) session.onExpose(def.expose);
  if (def.moves) session.onMoves(def.moves);
  return session;
}

/** Owns every session and attaches them to each incoming client port. */
export class Hub {
  private readonly sessions: ServerSession<any>[] = [];
  private readonly byName = new Map<string, ServerSession<any>>();
  private readonly channels = new Set<Channel>();
  readonly controlMeter = new ControlMeter();
  // Channel → stable windowId (from the main-process connect handshake).
  // The composition validation keys `win/<windowId>/...` requests on it.
  private readonly channelWindows = new Map<Channel, string>();
  private readonly windowClosedHooks = new Set<(windowId: string) => void>();
  // Per-CHANNEL teardown hooks. Unlike `windowClosed` (DESTROY only), these
  // fire on every port close — reload, renderer crash, and window close alike —
  // so a session holding per-channel native refcounts (the pipe broker's
  // connect ledger) can reconcile them when the renderer that took them goes
  // away, instead of wedging the consumer gate ON forever.
  private readonly channelClosedHooks = new Set<(ch: Channel) => void>();

  add<C extends Contract>(session: ServerSession<C>): ServerSession<C> {
    this.sessions.push(session);
    this.byName.set(session.name, session);
    return session;
  }

  /** `app`: the one app this process serves. */
  constructor(private readonly app = "") {}

  /** Exact-name lookup for agent requests. */
  agentSession(name: string): ServerSession<any> {
    const session = this.byName.get(name);
    if (session) return session;
    if (APPS.some((app) => app.session === name))
      throw new AgentError("not_this_app", `${name} is not open: this process serves ${this.app || "no app"}`, 409);
    throw new AgentError("unknown_session", `Unknown session ${name}`, 404);
  }

  /** The sessions to force idle before the cameras can be released, in registration order. */
  hardwareSessions(): ServerSession<any>[] { return this.sessions.filter(s => s.hardware); }

  eachSession(fn: (session: ServerSession<any>) => void): void { this.sessions.forEach(fn); }

  agentSessions(): unknown[] { return this.sessions.map(s => s.agentSnapshot()); }
  agentCleanup(): void { for (const s of this.sessions) s.agentCleanup(); }
  agentPatches(): unknown[] { return this.sessions.flatMap(s => s.agentPatches()); }
  observeAgent(fn: (event: unknown) => void): () => void {
    const disposers = this.sessions.map(s => s.observeAgent(event => fn({ session: s.name, event })));
    return () => disposers.forEach(dispose => dispose());
  }

  /** The stable windowId a channel's window carries, if the connect
   *  handshake supplied one. Undefined for untagged/legacy connections. */
  windowIdOf(ch: Channel): string | undefined {
    return this.channelWindows.get(ch);
  }

  /** Register a window-close hook: fires with the closed window's
   *  stable id when the MAIN process reports the BrowserWindow destroyed —
   *  the authoritative teardown signal for per-window state (a mere channel
   *  close also happens on RELOAD, where the windowId lives on). Returns an
   *  unregister disposer. */
  onWindowClosed(fn: (windowId: string) => void): () => void {
    this.windowClosedHooks.add(fn);
    return () => this.windowClosedHooks.delete(fn);
  }

  /** Main reported a window destroyed — dispatch the teardown hooks. */
  windowClosed(windowId: string): void {
    for (const fn of this.windowClosedHooks) fn(windowId);
  }

  /** Register a channel-close hook: fires with the
   *  Channel whenever its client port closes — reload, crash, or window close.
   *  The authoritative signal for reconciling per-channel native state (e.g.
   *  the pipe broker's connect refcounts). Returns an unregister disposer. */
  onChannelClosed(fn: (ch: Channel) => void): () => void {
    this.channelClosedHooks.add(fn);
    return () => this.channelClosedHooks.delete(fn);
  }

  /** `rings` leads to the window's preload, which passes the granted ring names on. */
  attach(port: MessagePortMain, meta?: { windowId?: string | null; caller?: WindowCaller | null; rings?: MessagePortMain }): void {
    port.start();
    const ch = new Channel(mainEndpoint(port), this.controlMeter, (ring) => meta?.rings?.postMessage(ring));
    this.channels.add(ch);
    if (meta?.windowId) this.channelWindows.set(ch, meta.windowId);
    const permit = permitFor(meta?.caller);
    for (const s of this.sessions) s.attach(ch, permit);
    // Config-store RPC no longer rides the orchestrator channel — renderer
    // `Store` clients talk to MAIN directly (config-store-main-authority.md).
    // Per-session interest: route subscribe/unsubscribe to the named session.
    ch.on(topic.subscribe, (payload: SessionSubscriptionPayload) => {
      const { name, passive, scope } = parseSubscriptionPayload(payload);
      if (passive || permitted(permit, name, "activate")) this.byName.get(name)?.subscribeScope(ch, passive, scope);
    });
    ch.on(topic.unsubscribe, (payload: SessionSubscriptionPayload) => {
      const { name, passive, scope } = parseSubscriptionPayload(payload);
      this.byName.get(name)?.unsubscribeScope(ch, passive, scope);
    });
    ch.on(topic.reopen, (name: string) => {
      if (permitted(permit, name, "activate")) this.byName.get(name)?.reopen();
    });
    port.on("close", () => {
      // Reconcile per-channel native state (pipe connect refcounts) BEFORE the
      // sessions detach — the hooks still need to look the channel up.
      for (const fn of this.channelClosedHooks) reportThrow("hub", () => fn(ch));
      for (const s of this.sessions) reportThrow(s.name, () => s.detach(ch));
      this.channels.delete(ch);
      this.channelWindows.delete(ch);
      meta?.rings?.close();
      ch.close(); // rejects any pending outbound requests, clears frame gate state
    });
  }

  /** Release every session's resources (called on orchestrator shutdown). */
  shutdown(): void {
    for (const s of this.sessions) s.dispose();
  }

  /** Broadcast a diagnostic error to every connected renderer, regardless of
   *  session subscription — for failures with no single owning session (e.g.
   *  the shared camera registry). */
  reportError(scope: string, message: string, level: ReportLevel = "error"): void {
    for (const ch of this.channels) ch.emit(topic.error, { scope, message, level });
  }

  /** Broadcast a `Span` to every connected renderer, live, the same
   *  way `reportError` broadcasts diagnostics — a future profiler window
   *  consumes this for a real-time timeline. */
  reportSpan(s: Span): void {
    for (const ch of this.channels) ch.emit(topic.span, s);
  }

  /** Per-topic frame stats summed across every connected channel (perf
   *  substrate — `system.perfSnapshot` aggregates this). */
  frameStatsSnapshot(): Record<
    string,
    FrameTopicStats
  > {
    const merged: Record<string, FrameTopicStats> = {};
    const timing = (count = 0, mean = 0, max = 0) => ({ count, mean, max });
    for (const ch of this.channels) {
      for (const [t, s] of Object.entries(ch.allFrameStats())) {
        const m = (merged[t] ??= {
          offered: 0,
          sent: 0,
          coalesced: 0,
          bytes: 0,
          window: { startedAt: s.window.startedAt, snapshotAt: s.window.snapshotAt, uptimeMs: s.window.uptimeMs },
          rates: { offeredPerSec: 0, sentPerSec: 0, coalescedPerSec: 0, bytesPerSec: 0 },
          timing: { convertMs: timing() },
        });
        m.offered += s.offered;
        m.sent += s.sent;
        m.coalesced += s.coalesced;
        m.bytes += s.bytes;
        m.window.startedAt = Math.min(m.window.startedAt, s.window.startedAt);
        m.window.snapshotAt = Math.max(m.window.snapshotAt, s.window.snapshotAt);
        m.window.uptimeMs = Math.max(m.window.uptimeMs, s.window.uptimeMs);
        const tc = s.timing.convertMs;
        const mc = m.timing.convertMs;
        if (tc.count > 0) {
          const total = mc.count + tc.count;
          mc.mean = total === 0 ? 0 : (mc.mean * mc.count + tc.mean * tc.count) / total;
          mc.count = total;
          mc.max = Math.max(mc.max, tc.max);
        }
      }
    }
    for (const m of Object.values(merged)) {
      const sec = Math.max(0.001, m.window.uptimeMs / 1000);
      m.rates = {
        offeredPerSec: m.offered / sec,
        sentPerSec: m.sent / sec,
        coalescedPerSec: m.coalesced / sec,
        bytesPerSec: m.bytes / sec,
      };
    }
    return merged;
  }
}
