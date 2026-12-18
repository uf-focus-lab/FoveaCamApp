// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The MEMS controller thread node: one long-lived singleton ("controller") created
// at orchestrator startup, binding/unbinding the active serial Controller as the
// controller session connects/disconnects. Position inputs push poses to the
// MCU; uploaded trajectories own the DAC
// while they run. Every input holds an actuation lease: the arbiter alone
// decides whether the drivers are energized.
// Native-free by construction
// (injected seams; type-only controller imports).
// spec: docs/spec/orchestration/controller.md#controller-node

import type { Pos } from "@lib/controller-codec";
import type {
  Controller,
  NativeMirrorSinkHandle,
  TrajectoryFrameOutcome,
  TrajectoryHandle,
  TrajectorySpec,
} from "./controller.js";
import { ActuationArbiter, type ActuationLease, type LeaseKind } from "./actuation.js";
import type { StreamType } from "@lib/orchestrator/graph-contract.js";
import type { TrajectoryStat } from "@lib/orchestrator/contracts.js";
import { nodeId } from "@lib/orchestrator/graph-contract.js";
import {
  registerGraphWiring,
  type GraphWiring,
  type WiredNode,
} from "./graph-topology.js";
import { mirrorHistory } from "./mirror-history.js";
import { hostNowNs } from "./time-align.js";

/** A commanded mirror pose (both eyes) — the position-stream payload. */
export interface PositionPair {
  left: Pos;
  right: Pos;
}

export interface OpenPositionOptions {
  /** Producer node id for the graph edge `from → controller` (port = the input
   *  `name`). Omit when the producer already draws its own `…→controller`
   *  edges (e.g. the marker servo's per-eye PID nodes) — no edge is registered. */
  from?: string;
  /** Initial pose — the seed `update()` echoes before a pose has been sent. */
  initial: PositionPair;
  /** Stream type of the registered edge (default analysis/"pid"). */
  type?: StreamType;
}

export interface PositionInput {
  /** Push a target pose and return its predicted volts. A pose enters the
   *  mirror history only once it is on the wire. While an uploaded trajectory
   *  runs the push is held and re-asserted when the run ends. */
  update(pos: PositionPair): PositionPair;
  /** Retire the graph edge and end the lease. */
  close(): Promise<void>;
}

/** Lifecycle of the node's uploaded trajectory:
 *  `uploading` (open/reupload in flight) → `ready` (committed, stopped) ⇄
 *  `running` (START sent until STOP / ENDED / run-level CANCELLED) →
 *  `detached` (controller unbound or swapped: pushes stop, the MCU table is
 *  gone with the old device — `reupload()` or `close()`) → `closed`. */
export type NodeTrajectoryState = TrajectoryStat["state"];

export interface OpenTrajectoryOptions {
  /** The node-input name: the graph edge port into `controller` (like a
   *  position input's name) and the stats row's label. */
  name: string;
}

/** The controller node's handle on one uploaded trajectory (disjoint eye lanes may coexist).
 *  @remarks spec: docs/spec/orchestration/controller.md#trajectory-ownership */
export interface NodeTrajectory {
  trim?(cycle: number, delayNs: number): Promise<void>;
  readonly name: string;
  /** MCU table id (null while detached / uploading). */
  readonly id: number | null;
  readonly state: NodeTrajectoryState;
  /** START at host-steady `atHostNs` (default: now on the MCU) for `cycles`
   *  (default 0 = forever). Holds every position input from this call until
   *  the run ends. Throws when detached/closed or already running. */
  start(atHostNs?: bigint, cycles?: number): Promise<void>;
  /** STOP (no-op unless running); position inputs then re-take the DAC. */
  stop(holdInputsUntilClose?: boolean): Promise<void>;
  /** STOP if running, DELETE the table (best-effort), retire the graph input
   *  and end the lease. Idempotent. */
  close(): Promise<void>;
  /** Every push for this table (OK and non-OK). OK pushes also reach the
   *  mirror history. Stops firing once detached. */
  onFrame(cb: (frame: TrajectoryFrameOutcome) => void): () => void;
  /** State transitions. `controllerAvailable` is true on a `detached`
   *  notification when a v2.2 controller is bound again — the cue for the
   *  session to decide whether to `reupload()` (never automatic). */
  onStateChange(
    cb: (
      state: NodeTrajectoryState,
      detail: { controllerAvailable: boolean },
    ) => void,
  ): () => void;
  /** Re-upload the same spec to the currently bound v2.2 controller (only
   *  from `detached`); back to `ready` on success, `detached` on failure. */
  reupload(): Promise<void>;
}

/** Native position input: a session pipes a native volts producer (compose brick
 *  `volt_out`) into the sink's `pos_in`; needs a bound v2 controller (stream +
 *  sink created lazily, detached on unbind/close).
 *  @remarks spec: docs/spec/orchestration/controller.md#native-position-input */
export interface OpenNativePositionOptions {
  initial: PositionPair;
  /** Graph node id for the sink's incoming link edge (default "controller"). */
  nodeId?: string;
  /** A native sink is live — pipe into `sink.pos_in` now. */
  onAttach(sink: NativeMirrorSinkHandle["sink"]): void;
  /** The sink is going away (unbind/close) — release the link now. */
  onDetach(): void;
}

export interface NativePositionInput {
  /** The live native sink (null while no v2 controller is bound). */
  readonly sink: NativeMirrorSinkHandle["sink"] | null;
  /** Detach the sink and end the lease. */
  close(): Promise<void>;
}

/** Non-OK trajectory pushes log at most once per status per this window. */
const TRAJECTORY_LOG_INTERVAL_MS = 1000;
/** Shared graph node id for uploaded-trajectory inputs (edges use their names). */
export const trajectoryNodeId = (): string =>
  `${nodeId.controller()}/trajectory`;
const TRAJECTORY_STREAM: StreamType = {
  kind: "analysis",
  schema: "trajectory",
};

/** Expected host-ns trigger instant of `marker` in `cycle` of a run started
 *  at `startHostNs`: start + cycle·period + marker offset (µs → ns). */
export function expectedTriggerNs(
  startHostNs: bigint,
  cycle: number,
  periodUs: number,
  markerOffsetUs: number,
): bigint {
  return (
    startHostNs +
    BigInt(cycle) * BigInt(periodUs) * 1000n +
    BigInt(markerOffsetUs) * 1000n
  );
}

/** At most one line per key per `intervalMs`; the next line after a quiet
 *  window carries how many were suppressed. Injected sink/clock for tests. */
export class RateLimitedLog {
  private readonly last = new Map<string, { at: number; suppressed: number }>();
  constructor(
    private readonly intervalMs = TRAJECTORY_LOG_INTERVAL_MS,
    private readonly sink: (msg: string) => void = (m) => console.warn(m),
    private readonly now: () => number = () => Date.now(),
  ) {}

  note(key: string, msg: string): void {
    const t = this.now();
    const entry = this.last.get(key);
    if (entry && t - entry.at < this.intervalMs) {
      entry.suppressed++;
      return;
    }
    const suffix = entry?.suppressed
      ? ` (+${entry.suppressed} suppressed)`
      : "";
    this.last.set(key, { at: t, suppressed: 0 });
    this.sink(msg + suffix);
  }
}

export class ControllerNode {
  private controller: Controller | null = null;
  private readonly arbiter = new ActuationArbiter();

  private readonly inputs = new Set<PositionInputImpl>();
  private readonly nativeInputs = new Set<NativePositionInputImpl>();
  private lastInput: PositionInputImpl | null = null;

  // Shared trajectories are exclusive. v2.3 independently clocked eye lanes
  // may coexist only when their eye masks are disjoint.
  private readonly trajectories = new Set<NodeTrajectoryImpl>();
  /** Legacy single-row view: Left/shared first, with all lanes available in stats. */
  private get trajectory(): NodeTrajectoryImpl | null { return this.trajectories.values().next().value ?? null; }

  // Topology: ONE stable wiring registered at construction (stays first in the
  // registration Set, so its declared `controller` node wins over any
  // placeholder a PID/​position edge would otherwise synthesize). `statsKey` is
  // MUTATED IN PLACE on connect/disconnect — the fold reads it live each snapshot
  // — so the node keeps its position without a churny re-register.
  private readonly wiringNode: WiredNode = {
    id: nodeId.controller(),
    kind: "controller",
    output: null,
    transport: "native",
  };
  private readonly wiring: GraphWiring = {
    nodes: [this.wiringNode],
    edges: [],
  };
  private readonly unregisterWiring: () => void;

  constructor() {
    this.unregisterWiring = registerGraphWiring(this.wiring);
  }

  // --- controller binding (sessions/controller on connect/disconnect) --------

  /** Bind the freshly-connected serial device and fold its `controller:<port>`
   *  serial meter into the node's stats. Inputs resume on their next update. */
  bindController(c: Controller): void {
    // A swap without an unbind still strands the trajectory on the old device.
    for (const t of this.trajectories) if (t.owner && t.owner !== c) t.detach();
    this.controller = c;
    this.arbiter.bind(c);
    this.wiringNode.statsKey = `controller:${c.port}`;
    // Report (never auto-reupload) that a detached trajectory could come back.
    for (const t of this.trajectories) if (t.state === "detached") t.notifyRebind(true);
    for (const input of this.nativeInputs) input.sync();
  }

  /** Unbind on disconnect: disable the drivers first, then drop every MCU
   *  stream (best-effort and bounded — the device may be gone). True when the
   *  disable was acknowledged or the device was known to be off. */
  async unbindController(): Promise<boolean> {
    const gone = this.controller;
    this.controller = null;
    delete this.wiringNode.statsKey;
    for (const t of this.trajectories) t.detach();
    const off = await this.arbiter.unbind();
    if (gone) await this.dropNativeInputs();
    return off;
  }

  private async dropNativeInputs(): Promise<void> {
    await Promise.allSettled([...this.nativeInputs].map(input => input.drop()));
  }

  async disarmed(c: Controller): Promise<void> {
    if (this.controller !== c) return;
    for (const t of this.trajectories) t.detach();
    await this.operator(false);
  }

  get connected(): boolean {
    return !!this.controller?.connected;
  }

  // --- actuation --------------------------------------------------------------

  /** The operator's enable switch; off latches until switched on again.
   *  Inputs re-create their streams once switched back on. */
  async operator(on: boolean): Promise<void> {
    if (!on) {
      try {
        await this.arbiter.operator(false);
        for (const t of this.trajectories) t.detach();
      } finally {
        await this.dropNativeInputs();
      }
      return;
    }
    await this.arbiter.operator(true);
    for (const input of this.nativeInputs) input.sync();
  }

  /** Latch the drivers off for the rest of the process and disable them.
   *  True only when the disable was acknowledged. */
  quiesce(): Promise<boolean> {
    return this.arbiter.quiesce().then(disarmed => {
      if (disarmed) for (const t of this.trajectories) t.detach();
      return disarmed;
    });
  }

  /** @internal */ get actuationPermitted(): boolean {
    return this.arbiter.permitted;
  }

  /** A lease on the drivers for an actuation path outside the node's inputs. */
  lease(kind: LeaseKind): ActuationLease {
    return this.arbiter.acquire(kind);
  }

  // --- position inputs -------------------------------------------------------

  /** Open a NATIVE position input (native-compose-controller.md). The sink
   *  attaches asynchronously (needs a bound v2 controller — now or on a later
   *  bind); the session reacts via `onAttach`/`onDetach`. */
  openNativePosition(
    name: string,
    opts: OpenNativePositionOptions,
  ): NativePositionInput {
    const input = new NativePositionInputImpl(this, name, opts, this.lease("native"));
    this.nativeInputs.add(input);
    input.sync();
    return input;
  }

  openPosition(name: string, opts: OpenPositionOptions): PositionInput {
    const input = new PositionInputImpl(this, name, opts, this.lease("pose"));
    this.inputs.add(input);
    if (opts.from !== undefined)
      this.wiring.edges.push({
        from: opts.from,
        to: nodeId.controller(),
        port: name,
        type: opts.type ?? PID_STREAM,
      });
    return input;
  }

  // --- uploaded trajectory (v2.2.0 CMD_TRAJECTORY, MirrorLink) ---------------

  /** Upload `spec` to the bound controller and own its selected eyes.
   *  v2.2 shared tables are exclusive; v2.3 accepts disjoint eye lanes.
   *  Holds a lease from open to close. Resolves once the table is committed
   *  (`ready`).
   *  @remarks spec: docs/spec/orchestration/controller.md#trajectory-ownership */
  async openTrajectory(
    spec: TrajectorySpec,
    opts: OpenTrajectoryOptions,
  ): Promise<NodeTrajectory> {
    if (!!spec.leftOnly === !!spec.rightOnly) throw new Error("Choose exactly one trajectory eye");
    const mask = spec.leftOnly ? 1 : 2;
    for (const existing of this.trajectories) {
      if ((existing.eyeMask & mask) !== 0)
        throw new Error(`A trajectory ("${existing.name}") is already open on the controller node for this eye — close it first`);
    }
    const c = this.controller;
    if (!c) throw new Error("openTrajectory requires a bound controller");
    // Reserve the slot SYNCHRONOUSLY so a concurrent open is refused too.
    const t = new NodeTrajectoryImpl(this, opts.name, spec, this.lease("trajectory"));
    this.trajectories.add(t);
    this.wiring.nodes.push(t.wiringNode);
    this.wiring.edges.push({
      from: trajectoryNodeId(),
      to: nodeId.controller(),
      port: opts.name,
      type: TRAJECTORY_STREAM,
    });
    try {
      await t.upload(c);
    } catch (error) {
      await t.discard();
      throw error;
    }
    return t;
  }

  /** The open trajectory's stats row (null when none) — published in the
   *  controller session telemetry. */
  trajectorySnapshot(): TrajectoryStat | null {
    return this.trajectory?.snapshot() ?? null;
  }

  /** Node-level stats: per position input (held counters) + the trajectory row. */
  statsSnapshot(): {
    inputs: Array<ReturnType<PositionInputImpl["stats"]>>;
    trajectory: TrajectoryStat | null;
    trajectories: TrajectoryStat[];
  } {
    return {
      inputs: [...this.inputs].map((i) => i.stats()),
      trajectory: this.trajectorySnapshot(),
      trajectories: [...this.trajectories].map(t=>t.snapshot()),
    };
  }

  /** @internal — an input held a push during the run (trajectory stats). */
  noteHeldPush(): void {
    for (const t of this.trajectories) t.noteHeldPush();
  }

  /** @internal — true while THE trajectory runs on `c`: position inputs hold
   *  their pushes (the firmware REJects stream writes meanwhile). */
  trajectoryOwnsDac(c: Controller): boolean {
    return [...this.trajectories].some(t => t.ownsDac && t.owner === c);
  }

  /** @internal — the run ended (STOP / ENDED / run-level CANCELLED / close):
   *  every position input re-takes the DAC with its latest pose. */
  resumeInputs(): void {
    if (this.controller && this.trajectoryOwnsDac(this.controller)) return;
    this.lastInput?.resume();
  }

  /** @internal — release the trajectory slot + graph input. */
  retireTrajectory(t: NodeTrajectoryImpl): void {
    if (!this.trajectories.delete(t)) return;
    const n = this.wiring.nodes.indexOf(t.wiringNode);
    if (n >= 0) this.wiring.nodes.splice(n, 1);
    const e = this.wiring.edges.findIndex(
      (x) => x.from === trajectoryNodeId() && x.to === nodeId.controller() && x.port === t.name,
    );
    if (e >= 0) this.wiring.edges.splice(e, 1);
  }

  // --- internals shared with PositionInputImpl -------------------------------

  /** @internal */ get liveController(): Controller | null {
    return this.controller;
  }

  /** @internal — only the latest JS input may resume a held pose. */
  noteUpdate(input: PositionInputImpl): void {
    this.lastInput = input;
  }

  isLatest(input: PositionInputImpl): boolean {
    return this.lastInput === input;
  }

  get hasPositionInput(): boolean {
    return this.lastInput?.active === true || this.nativeEngaged();
  }

  /** @internal — remove a closed input and its graph edge. */
  retireInput(input: PositionInputImpl): void {
    this.inputs.delete(input);
    if (this.lastInput === input) this.lastInput = null;
    const idx = this.wiring.edges.findIndex(
      (e) =>
        e.to === nodeId.controller() &&
        e.port === input.name &&
        e.from === input.from,
    );
    if (idx >= 0) this.wiring.edges.splice(idx, 1);
  }

  /** @internal — native attach and delivery take priority over the JS fallback. */
  nativeEngaged(): boolean {
    for (const n of this.nativeInputs) if (n.engagedOrPending) return true;
    return false;
  }

  /** @internal */
  retireNativeInput(input: NativePositionInputImpl): void {
    this.nativeInputs.delete(input);
  }

  /** Retire the node entirely (test/teardown). */
  dispose(): void {
    for (const t of this.trajectories) t.detach();
    this.trajectories.clear();
    this.unregisterWiring();
  }
}

/** Default control-edge type (no frame on the control path — scalars). */
const PID_STREAM: StreamType = { kind: "analysis", schema: "pid" };

class PositionInputImpl implements PositionInput {
  private starting = false;
  active = false;
  private closed = false;
  private lastPredicted: PositionPair;
  private latest: PositionPair;
  // A push arrived while a trajectory owned the DAC (held, not sent).
  private held = false;
  private heldPushes = 0;

  constructor(
    private readonly node: ControllerNode,
    readonly name: string,
    readonly opts: OpenPositionOptions,
    private readonly lease: ActuationLease,
  ) {
    this.lastPredicted = clonePair(opts.initial);
    this.latest = clonePair(opts.initial);
  }

  get from(): string | undefined {
    return this.opts.from;
  }

  update(pos: PositionPair): PositionPair {
    if (this.closed || !finitePair(pos)) return this.lastPredicted;
    this.latest = clonePair(pos);
    this.active = true;
    this.node.noteUpdate(this);

    const c = this.node.liveController;
    if (!c) return this.lastPredicted; // no device — mirror holds, nothing recorded

    // An uploaded trajectory owns the DAC: the firmware would REJ the UPDATE.
    // Hold the pose (`latest`) and re-assert it when the run ends (resume()).
    if (this.node.trajectoryOwnsDac(c)) {
      this.held = true;
      this.heldPushes++;
      this.node.noteHeldPush();
      return this.lastPredicted;
    }

    if (!this.node.actuationPermitted) return this.lastPredicted;
    const predicted = c.predictVolts({ left: pos.left, right: pos.right });
    if (!this.node.nativeEngaged()) this.send(c);
    return predicted;
  }

  resume(): void {
    const c = this.node.liveController;
    this.held = false;
    if (c && !this.closed && !this.node.nativeEngaged() && this.node.actuationPermitted)
      this.send(c, true);
  }

  private send(c: Controller, force = false): void {
    if (c.enabled && this.leaseOwner === c) {
      if (c.updatePose(this.latest, force)) this.lastPredicted = c.predictVolts(this.latest);
      mirrorHistory.record(hostNowNs(), this.lastPredicted.left, this.lastPredicted.right);
      return;
    }
    if (this.starting) return;
    this.starting = true;
    void this.lease.energize().then(() => {
      this.leaseOwner = c;
      if (this.closed || this.node.liveController !== c || !this.node.isLatest(this) ||
          !this.node.actuationPermitted || this.node.nativeEngaged() || this.node.trajectoryOwnsDac(c))
        return;
      if (c.updatePose(this.latest, true)) {
        this.lastPredicted = c.predictVolts(this.latest);
        mirrorHistory.record(hostNowNs(), this.lastPredicted.left, this.lastPredicted.right);
      }
    }).catch(() => {}).finally(() => {
      this.starting = false;
    });
  }

  private leaseOwner: Controller | null = null;

  stats() {
    return {
      name: this.name,
      active: this.active,
      held: this.held,
      heldPushes: this.heldPushes,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.node.retireInput(this);
    await this.lease.release().catch(() => {});
  }
}

/** The native position input (native-compose-controller.md) — see
 *  {@link OpenNativePositionOptions}. All async transitions reconcile against
 *  controller swaps mid-await (the PositionInputImpl.ensureStream idiom). */
class NativePositionInputImpl implements NativePositionInput {
  private handle: NativeMirrorSinkHandle | null = null;
  private creating = false;
  private closed = false;

  constructor(
    private readonly node: ControllerNode,
    readonly name: string,
    private readonly opts: OpenNativePositionOptions,
    private readonly lease: ActuationLease,
  ) {}

  get sink(): NativeMirrorSinkHandle["sink"] | null {
    return this.handle?.sink ?? null;
  }

  /** @internal — attached OR attach in flight (the JS-stream suppression
   *  window; see ControllerNode.nativeEngaged). */
  get engagedOrPending(): boolean {
    return !this.closed && (this.creating || this.handle !== null);
  }

  /** @internal — attach to the current controller when actuation is permitted. */
  sync(): void {
    const c = this.node.liveController;
    if (this.closed || this.handle || this.creating || !c || !this.node.actuationPermitted)
      return;
    this.creating = true;
    void (async () => {
      try {
        await this.lease.energize();
        const h = await c.createNativeMirrorSink(
          this.opts.initial,
          this.opts.nodeId ?? nodeId.controller(),
        );
        if (this.closed || this.node.liveController !== c || !this.node.actuationPermitted) {
          h.close();
          return;
        }
        this.handle = h;
        try {
          this.opts.onAttach(h.sink);
        } catch {
          // a session attach fault must not wedge the node
        }
      } catch {
        // enable / create failed — a later bind retries via sync()
      } finally {
        this.creating = false;
      }
    })();
  }

  /** @internal — detach on unbind (sink released; TERMINATE best-effort). */
  async drop(): Promise<void> {
    const h = this.handle;
    this.handle = null;
    if (!h) return;
    try {
      this.opts.onDetach();
    } catch {
      // session detach fault — keep tearing down
    }
    try {
      h.close();
    } catch {
      // best-effort — the device may already be gone
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.drop();
    this.node.retireNativeInput(this);
    await this.lease.release().catch(() => {});
  }
}

/** THE node trajectory — see {@link NodeTrajectory}. All async transitions
 *  reconcile against unbind/swap/close mid-await (the ensureStream idiom). */
class NodeTrajectoryImpl implements NodeTrajectory {
  private holdUntilClose = false;
  get ownsDac():boolean { return this._state === "running" || (this.holdUntilClose && this._state !== "closed" && this._state !== "detached"); }
  get eyeMask(): number { return this.spec.leftOnly ? 1 : this.spec.rightOnly ? 2 : 3; }
  private _state: NodeTrajectoryState = "uploading";
  private handle: TrajectoryHandle | null = null;
  /** The controller the uploaded table lives on (null while detached). */
  owner: Controller | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly frameListeners = new Set<
    (f: TrajectoryFrameOutcome) => void
  >();
  private readonly stateListeners = new Set<
    (
      state: NodeTrajectoryState,
      detail: { controllerAvailable: boolean },
    ) => void
  >();
  private readonly log = new RateLimitedLog();
  // Run + lifetime stats.
  private startHostNs: bigint | null = null;
  /** The controller offset `startHostNs` is expressed under (a re-ping moves
   *  it; `rebaseStart` follows, so lateness never steps). */
  private startOffsetNs = 0n;
  private startExact = false;
  private cyclesSeen = 0;
  private lastMarker: number | null = null;
  private lastCycle: number | null = null;
  private lastLatenessUs: number | null = null;
  private readonly statusCounts: Record<string, number> = {};
  private heldPushes = 0;

  readonly wiringNode: WiredNode = {
    id: trajectoryNodeId(),
    kind: "trajectory",
    output: TRAJECTORY_STREAM,
    transport: "native",
  };

  constructor(
    private readonly node: ControllerNode,
    readonly name: string,
    private readonly spec: TrajectorySpec,
    private readonly lease: ActuationLease,
  ) {}

  get id(): number | null {
    return this.handle?.id ?? null;
  }

  get state(): NodeTrajectoryState {
    return this._state;
  }

  /** Re-express `startHostNs` under the controller's CURRENT MCU→host offset:
   *  push timestamps ride that offset, the START carried an MCU instant. */
  private rebaseStart(): void {
    const offset = this.node.liveController?.clockOffsetNs;
    if (
      typeof offset !== "bigint" ||
      offset === this.startOffsetNs ||
      this.startHostNs === null
    )
      return;
    this.startHostNs += offset - this.startOffsetNs;
    this.startOffsetNs = offset;
  }

  /** Unnarrowed state probe (the state changes across awaits). */
  private isState(state: NodeTrajectoryState): boolean {
    return this._state === state;
  }

  private setState(
    state: NodeTrajectoryState,
    controllerAvailable = false,
  ): void {
    this._state = state;
    for (const cb of this.stateListeners) {
      try {
        cb(state, { controllerAvailable });
      } catch {
        // a session listener fault must not wedge the node
      }
    }
  }

  /** @internal — upload to `c` (open / reupload). START needs enabled drivers. */
  async upload(c: Controller): Promise<void> {
    this.setState("uploading");
    await this.lease.energize();
    const h = await c.uploadTrajectory(this.spec);
    if (this._state !== "uploading" || this.node.liveController !== c) {
      // Closed / unbound / swapped while uploading — the table is orphaned.
      try {
        await h.dispose();
      } catch {
        // best-effort — the device may already be gone
      }
      throw new Error(
        this._state === "closed"
          ? "trajectory closed during upload"
          : "controller changed during trajectory upload",
      );
    }
    this.handle = h;
    this.owner = c;
    this.unsubscribe = h.onFrame((f) => this.onPush(f));
    this.setState("ready");
  }

  /** @internal — a failed open: free the slot without wire traffic beyond
   *  what upload() already cleaned up. */
  async discard(): Promise<void> {
    this._state = "closed";
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.handle = null;
    this.owner = null;
    this.node.retireTrajectory(this);
    await this.lease.release().catch(() => {});
  }

  async start(atHostNs?: bigint, cycles = 0): Promise<void> {
    if (this._state === "detached")
      throw new Error(
        `Trajectory "${this.name}" is detached (controller unbound or swapped) — reupload() or close() it`,
      );
    if (this._state === "closed")
      throw new Error(`Trajectory "${this.name}" is closed`);
    if (this._state === "uploading")
      throw new Error(`Trajectory "${this.name}" is still uploading`);
    if (this._state === "running")
      throw new Error(
        `Trajectory "${this.name}" is already running — stop() it first`,
      );
    const h = this.handle!;
    // Per-run stats. t_start = 0 ("now" on the MCU) leaves only a host-side
    // estimate of the start instant — lateness is then approximate.
    this.startHostNs = atHostNs ?? hostNowNs();
    this.startOffsetNs = this.node.liveController?.clockOffsetNs ?? 0n;
    this.startExact = atHostNs !== undefined;
    this.cyclesSeen = 0;
    this.lastMarker = null;
    this.lastCycle = null;
    this.lastLatenessUs = null;
    // Hold inputs BEFORE START goes out: no stream write may race it.
    this.setState("running");
    try {
      await h.start(atHostNs, cycles);
    } catch (error) {
      if (this.isState("running")) {
        this.setState("ready");
        this.node.resumeInputs();
      }
      throw error;
    }
  }

  async trim(cycle: number, delayNs: number): Promise<void> {
    if (this._state !== "running" || !this.handle?.trim) throw new Error("Raster is not running");
    await this.handle.trim(cycle, delayNs);
  }

  async stop(holdInputsUntilClose = false): Promise<void> {
    if (holdInputsUntilClose) this.holdUntilClose = true;
    if (this._state !== "running") return;
    await this.handle!.stop();
    this.endRun();
  }

  /** Run over (STOP ack / ENDED / run-level CANCELLED): inputs re-take the DAC. */
  private endRun(): void {
    if (this._state !== "running") return;
    this.setState("ready");
    this.node.resumeInputs();
  }

  async close(): Promise<void> {
    if (this._state === "closed") return;
    const wasRunning = this._state === "running";
    const hadOwnership = this.ownsDac;
    const h = this.handle;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.handle = null;
    this.owner = null;
    this.setState("closed");
    this.frameListeners.clear();
    if (h) {
      try {
        if (wasRunning) await h.stop();
      } catch {
        // best-effort — DELETE stops a running table anyway
      }
      try {
        await h.dispose(); // DELETE
      } catch {
        // best-effort — the device may already be gone
      }
    }
    if (hadOwnership) this.node.resumeInputs();
    this.stateListeners.clear();
    this.node.retireTrajectory(this);
    await this.lease.release().catch(() => {});
  }

  onFrame(cb: (frame: TrajectoryFrameOutcome) => void): () => void {
    this.frameListeners.add(cb);
    return () => {
      this.frameListeners.delete(cb);
    };
  }

  onStateChange(
    cb: (
      state: NodeTrajectoryState,
      detail: { controllerAvailable: boolean },
    ) => void,
  ): () => void {
    this.stateListeners.add(cb);
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  async reupload(): Promise<void> {
    if (this._state !== "detached")
      throw new Error(
        `Trajectory "${this.name}" is ${this._state}, not detached`,
      );
    const c = this.node.liveController;
    if (!c) throw new Error("reupload requires a bound controller");
    try {
      await this.upload(c);
    } catch (error) {
      if (this.isState("uploading")) this.setState("detached");
      throw error;
    }
  }

  /** @internal — the controller went away (unbind / swap / node dispose):
   *  stop listening, forget the table (it lived on that device), no wire. */
  detach(): void {
    if (this._state === "closed" || this._state === "detached") return;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.handle = null;
    this.owner = null;
    this.setState("detached");
  }

  /** @internal — a position-input push was held during this run. */
  noteHeldPush(): void {
    this.heldPushes++;
  }

  /** @internal — a controller bound while detached: report, never reupload. */
  notifyRebind(controllerAvailable: boolean): void {
    if (this._state === "detached")
      this.setState("detached", controllerAvailable);
  }

  private onPush(f: TrajectoryFrameOutcome): void {
    if (this._state === "closed" || this._state === "detached") return;
    this.statusCounts[f.status] = (this.statusCounts[f.status] ?? 0) + 1;
    if (f.marker !== null) {
      this.lastMarker = f.marker;
      this.lastCycle = f.cycle;
      if (f.cycle + 1 > this.cyclesSeen) this.cyclesSeen = f.cycle + 1;
    }
    if (f.status === "OK" && f.marker !== null) {
      const marker = this.spec.markers?.[f.marker];
      if (marker && this.startHostNs !== null) {
        this.rebaseStart();
        this.lastLatenessUs =
          Number(
            f.tTrigger -
              expectedTriggerNs(
                this.startHostNs,
                f.cycle,
                this.spec.periodUs,
                marker.tOffsetUs,
              ),
          ) / 1000;
      }
      // While the MCU owns the DAC the exposure-averaged position is the
      // only trustworthy mirror position.
      mirrorHistory.record(f.tExposure, f.left, f.right);
    } else {
      this.log.note(
        f.status,
        `controller: trajectory "${this.name}" (id ${f.trajectoryId}) push ${f.status}` +
          (f.marker === null
            ? " (run-level)"
            : ` at marker ${f.marker}, cycle ${f.cycle}`),
      );
      // Run-level end: the MCU no longer owns the DAC (ENDED → HOLD at phase
      // 0; CANCELLED → system disabled).
      if (
        f.marker === null &&
        (f.status === "ENDED" || f.status === "CANCELLED")
      )
        this.endRun();
    }
    for (const cb of this.frameListeners) {
      try {
        cb(f);
      } catch (error) {
        console.error("trajectory onFrame listener threw:", error);
      }
    }
  }

  snapshot(): TrajectoryStat {
    return {
      name: this.name,
      id: this.id,
      state: this._state,
      running: this._state === "running",
      periodUs: this.spec.periodUs,
      markers: this.spec.markers?.length ?? 0,
      cyclesSeen: this.cyclesSeen,
      statusCounts: { ...this.statusCounts },
      lastMarker: this.lastMarker,
      lastCycle: this.lastCycle,
      lastLatenessUs: this.lastLatenessUs,
      latenessExact: this.startExact,
      heldPushes: this.heldPushes,
    };
  }
}

function clonePair(p: PositionPair): PositionPair {
  return { left: { ...p.left }, right: { ...p.right } };
}

function finitePair(p: PositionPair): boolean {
  return (
    Number.isFinite(p.left.x) &&
    Number.isFinite(p.left.y) &&
    Number.isFinite(p.right.x) &&
    Number.isFinite(p.right.y)
  );
}



// --- module singleton (obtained like `activeController`) ---------------------
// ONE node per orchestrator process. `controllerNode()` lazily creates it (and
// registers its topology wiring); index.ts touches it at startup and
// sessions/controller.ts binds/unbinds the device on it.

let singleton: ControllerNode | null = null;

export function controllerNode(): ControllerNode {
  if (!singleton) singleton = new ControllerNode();
  return singleton;
}

/** Test hook: dispose + clear the singleton between cases. */
export function resetControllerNodeForTest(): void {
  singleton?.dispose();
  singleton = null;
}

/** A recursive-`setTimeout` pace loop (fake-timer friendly) for sessions that
 *  drive a position input at a fixed cadence — the push-model replacement for
 *  `startActuationLoop`'s internal 1 ms timer (the SESSION now owns the pacing;
 *  the node only transports). Returns a stop function. A throwing tick is
 *  swallowed so one bad frame can't kill the loop. */
export function startPacer(intervalMs: number, tick: () => void): () => void {
  let running = true;
  void (async () => {
    while (running) {
      try {
        tick();
      } catch {
        // a bad tick must not tear the pace loop down
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  })();
  return () => {
    running = false;
  };
}
