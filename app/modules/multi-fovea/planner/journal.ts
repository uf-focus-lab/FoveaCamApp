// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { randomUUID } from "node:crypto";
import { createWriteStream, openSync, type WriteStream } from "node:fs";
import { finished } from "node:stream/promises";
import type { PlannedVisit, VisitRig, VisitTurn } from "./loop";
import type { TargetDefinition } from "./targets";
import type { compileStaticTour } from "./tour";
import type { VisitEvent } from "@orchestrator/visit-controller";
import { hostNowNs } from "@orchestrator/time-align";
import { VisitAssociations, type RollingClock } from "./associations";

type Source = "rig" | "rolling" | "simulation";
type Status = "complete" | "stopped" | "failed";
type Tour = ReturnType<typeof compileStaticTour>;
type JournalOptions = {
  source: Source;
  runId?: string;
  metadata?: Record<string, unknown>;
};
type Event = { kind: string; run?: number; visit?: number };
type RollingEvidence = { banked?: boolean };
type CameraTiming = { cameras?: VisitRig["cameras"]; cameraMode?: "TriggerWidth" | "Timed"; timedUs?: number };
type Stamped = Event & { seq: number; receivedNs: bigint; rollingClock?: RollingClock; markerCameras?: VisitRig["cameras"] };

// Two eight-marker banks plus evidence from the previously active visit.
const BANKED_RECENT_PLANS = 16;
const BANKED_RECENT_EVENTS = 224;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const serialize = (_: string, value: unknown) => typeof value === "bigint" ? value.toString() : value;

/** One executor run may span several recordings. Plans retain their original
 *  IDs even when a recording starts between reservation and execution. */
export class VisitJournal {
  readonly runId: string;
  private seq = 0;
  private targets: readonly TargetDefinition[] = [];
  private recent: PlannedVisit[] = [];
  private activeVisit?: number;
  private dynamics?: Record<string, unknown>;

  setDynamics(snapshot: Record<string, unknown>) {
    this.dynamics = snapshot;
    this.event({ kind: "mirror-dynamics", ...snapshot });
  }
  private rolling?: Stamped & CameraTiming & RollingEvidence;
  private clock?: RollingClock;
  private associations?: VisitAssociations;
  private evidence: Stamped[] = [];
  private table?: Tour;
  private output?: WriteStream;
  private drained?: Promise<void>;
  private error?: Error;
  private closing = false;
  private drops = 0;
  private counts: Record<string, number> = {};

  constructor(private readonly options: JournalOptions) {
    this.runId = options.runId ?? randomUUID();
  }

  get active() { return !!this.output && !this.closing; }

  setRollingClock(clock: RollingClock | null) {
    this.clock = clock ?? undefined;
    if (this.active) {
      this.write({ kind: "rolling-clock", clock });
      if (clock) this.beginAssociations();
    }
  }

  private beginAssociations() {
    return this.associations ??= new VisitAssociations(event => this.write(event));
  }

  private associate(event: Event, clock: RollingClock | undefined, receivedNs: bigint,
                    cameras = this.rolling?.cameras) {
    if (!clock || event.kind !== "marker" || event.run !== this.rolling?.run) return;
    const plan = this.recent.find(p => p.visit === event.visit);
    if (plan) this.beginAssociations().marker(event as VisitEvent, plan, clock, receivedNs, cameras);
  }

  awaitingReadout() {
    return this.options.source === "rolling" && this.closing &&
      !!this.associations?.awaitingReadout(process.hrtime.bigint());
  }

  start(path: string, context: Record<string, unknown> = {}) {
    if (this.output) throw new Error("Visit journal already open");
    const out = createWriteStream(path, { fd: openSync(path, "wx", 0o600) });
    this.output = out;
    this.error = undefined;
    this.drops = 0;
    this.counts = Object.create(null);
    this.closing = false;
    this.drained = finished(out).catch(error => { this.error = error; });
    const identity = { schema: "fovea.visits/v1", recordingId: randomUUID(), runId: this.runId };
    this.write({
      kind: "checkpoint", ...identity, source: this.options.source, logTimeNs: hostNowNs(),
      wallTime: new Date().toISOString(), watermark: this.seq,
      metadata: this.options.metadata, mirrorDynamics: this.dynamics, context, targets: this.targets, recentPlans: this.recent,
      tour: this.table, rolling: this.rolling, rollingClock: this.clock, recentEvents: this.evidence,
    });
    if (this.clock) this.beginAssociations();
    for (const event of this.evidence) this.associate(event, event.rollingClock, event.receivedNs, event.markerCameras);
    return identity;
  }

  roster(targets: readonly TargetDefinition[]) {
    const ids = new Set(targets.map(t => t.id));
    const logTimeNs = hostNowNs();
    const removed = this.targets.filter(t => !ids.has(t.id)).map(t => t.id);
    this.targets = structuredClone(targets);
    this.event({ kind: "roster", targets: this.targets, removed, logTimeNs });
  }

  turn(turn: VisitTurn) {
    if (turn.kind === "planned") {
      // Queue retries can produce multiple plans while the same visit is exposing.
      // Keep its plan until the firmware delivers the terminal event.
      const priorCount = this.rolling?.banked ? BANKED_RECENT_PLANS - 1 : 1;
      const cutoff = this.recent.length - priorCount;
      this.recent = [...this.recent.filter((plan, index) =>
        index >= cutoff || plan.visit === this.activeVisit), turn];
      this.evidence = this.evidence.filter(e => this.recent.some(p => p.visit === e.visit));
    }
    this.event(turn);
  }

  tour(tour: Tour) {
    this.table = tour;
    this.event({ kind: "tour", tour });
  }

  event<T extends Event>(event: T) {
    const receivedNs = process.hrtime.bigint();
    if (event.kind === "rolling") {
      if (this.rolling) this.targets = [];
      this.rolling = structuredClone({ ...event, seq: this.seq + 1, receivedNs });
      this.table = undefined;
      this.recent = [];
      this.activeVisit = undefined;
      this.evidence = [];
    } else if (this.rolling && event.run === this.rolling.run && event.kind === "camera-timing") {
      const { cameras, cameraMode, timedUs } = event as Event & CameraTiming;
      Object.assign(this.rolling, structuredClone({ cameras, cameraMode, timedUs }));
    } else if (this.rolling && event.run === this.rolling.run &&
        this.recent.some(plan => plan.visit === event.visit) &&
        ["reserved", "started", "marker", "finished", "cancelled", "fault"].includes(event.kind)) {
      if (event.kind === "started") this.activeVisit = event.visit;
      if (event.visit === this.activeVisit && ["finished", "cancelled", "fault"].includes(event.kind))
        this.activeVisit = undefined;
      // Bound the evidence retained for a recording checkpoint.
      this.evidence.push(structuredClone({ ...event, seq: this.seq + 1, receivedNs,
        ...(event.kind === "marker" && { rollingClock: this.clock, markerCameras: this.rolling.cameras }) }));
      if (this.evidence.length > (this.rolling.banked ? BANKED_RECENT_EVENTS : 24)) this.evidence.shift();
    }
    if (this.active) {
      this.write(event, receivedNs);
      this.associate(event, this.clock, receivedNs);
    } else this.seq++;
  }

  cutoff() {
    if (!this.active) return;
    this.write({ kind: "cutoff" });
    this.closing = true;
  }

  /** Native write notices may arrive during the final recorder drain. */
  recorded(stream: string, frameSeq: number, tNs: bigint, logTimeNs: bigint) {
    if (!this.output) return;
    this.write({
      kind: "recorded", stream, frameSeq, tNs, logTimeNs,
      ...(!this.associations ? { association: null, reason: "no verified visit join" } : {}),
    });
    this.associations?.frame(stream, frameSeq, tNs, logTimeNs);
  }

  private write<T extends Event>(event: T, receivedNs = process.hrtime.bigint()) {
    const out = this.output!;
    const seq = ++this.seq;
    if (this.error) return;
    try {
      const line = JSON.stringify({
        ...event, runId: this.runId, seq, receivedNs,
      }, serialize) + "\n";
      if (event.kind !== "end" && out.writableLength + Buffer.byteLength(line) > MAX_PENDING_BYTES) {
        this.drops++;
        return;
      }
      out.write(line);
      this.counts[event.kind] = (this.counts[event.kind] ?? 0) + 1;
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));
    }
  }

  async stop(status: Status = "complete", details: Record<string, unknown> = {}) {
    const out = this.output;
    if (!out) return;
    this.cutoff();
    this.associations?.drain();
    this.associations = undefined;
    const execution = this.options.source !== "rolling" ? undefined
      : this.counts.fault || this.counts["release-error"] ? "failed"
      : this.counts.interrupted ? "interrupted"
      : this.counts.released ? "released" : "unconfirmed";
    this.write({
      kind: "end", status: this.drops ? "failed" : status, execution, droppedEvents: this.drops,
      counts: this.counts, details, wallTime: new Date().toISOString(),
    });
    out.end();
    const timeout = setTimeout(() => out.destroy(new Error("Visit journal flush timed out")), 5_000);
    try {
      await this.drained;
      if (this.error) throw this.error;
      if (this.drops) throw new Error(`Visit journal lost ${this.drops} events`);
    } finally {
      clearTimeout(timeout);
      this.output = undefined;
    }
  }
}
