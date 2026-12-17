import { VisitAssociations, type ExposurePlan, type RollingClock } from "@modules/multi-fovea/planner/associations";
import type { VisitEvent } from "@orchestrator/visit-controller";

type Row = Record<string, unknown>;

function object(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function ns(value: unknown): bigint | undefined {
  return typeof value === "string" && /^\d{1,24}$/.test(value) ? BigInt(value) : undefined;
}

function clockOf(value: unknown): RollingClock | undefined {
  const row = object(value);
  const offsetNs = typeof row?.offsetNs === "string" && /^-?\d{1,24}$/.test(row.offsetNs)
    ? BigInt(row.offsetNs) : undefined;
  const toleranceUs = row?.toleranceUs;
  const maxSkewUs = row?.maxSkewUs;
  if (offsetNs === undefined || typeof toleranceUs !== "number" || !Number.isFinite(toleranceUs) || toleranceUs < 0 ||
      typeof maxSkewUs !== "number" || !Number.isFinite(maxSkewUs) || maxSkewUs < 0) return;
  return { offsetNs, toleranceUs, maxSkewUs };
}

function validEdge(value: unknown) {
  if (value === undefined || value === null) return true;
  const row = object(value);
  return row && Number.isSafeInteger(row.riseUs) && Number.isSafeInteger(row.fallUs);
}

/** Replay the evidence used by the online recorder, one journal row at a time. */
export class VisitReconstruction {
  private run?: number;
  private clock?: RollingClock;
  private readonly pending = new Map<number, ExposurePlan>();
  private readonly reserved = new Map<number, ExposurePlan>();
  private readonly associations: Row[] = [];
  private readonly stereo: Row[] = [];
  private readonly matcher = new VisitAssociations(row => {
    if (row.kind === "stereo") this.stereo.push(row);
    else this.associations.push({
      ...row, logTimeNs: typeof row.logTimeNs === "bigint" ? row.logTimeNs.toString() : row.logTimeNs,
    });
  });

  addRow(row: Row) {
    switch (row.kind) {
      case "checkpoint": {
        if (row.schema !== "fovea.visits/v1") break;
        const rolling = object(row.rolling);
        this.changeRun(rolling?.run);
        this.clock = clockOf(row.rollingClock);
        for (const plan of Array.isArray(row.recentPlans) ? row.recentPlans : []) {
          const entry = object(plan);
          if (entry) this.plan(entry);
        }
        for (const event of Array.isArray(row.recentEvents) ? row.recentEvents : []) {
          const entry = object(event);
          if (!entry) continue;
          if (entry.kind === "marker") this.marker(entry, clockOf(entry.rollingClock));
          else if (entry.kind === "reserved") this.addRow(entry);
        }
        break;
      }
      case "rolling":
        this.changeRun(row.run);
        break;
      case "rolling-clock":
        this.clock = clockOf(row.clock);
        break;
      case "planned":
        this.plan(row);
        break;
      case "reserved": {
        if (row.run !== this.run || typeof row.visit !== "number") break;
        const plan = this.pending.get(row.visit);
        if (plan) this.remember(this.reserved, row.visit, plan);
        break;
      }
      case "marker":
        this.marker(row, this.clock);
        break;
      case "recorded": {
        const { stream, frameSeq } = row;
        const tNs = ns(row.tNs), logTimeNs = ns(row.logTimeNs);
        if ((stream === "left" || stream === "right") && typeof frameSeq === "number" &&
            Number.isSafeInteger(frameSeq) && frameSeq >= 0 && tNs !== undefined && logTimeNs !== undefined)
          this.matcher.frame(stream, frameSeq, tNs, logTimeNs);
        break;
      }
    }
  }

  resolve(): { associations: Row[]; stereo: Row[] } {
    this.matcher.drain();
    return { associations: this.associations, stereo: this.stereo };
  }

  private changeRun(run: unknown) {
    this.run = typeof run === "number" && Number.isSafeInteger(run) ? run : undefined;
    this.pending.clear();
    this.reserved.clear();
  }

  private remember(plans: Map<number, ExposurePlan>, visit: number, plan: ExposurePlan) {
    plans.delete(visit);
    plans.set(visit, plan);
    if (plans.size > 64) plans.delete(plans.keys().next().value!);
  }

  private plan(row: Row) {
    const target = object(row.target);
    const schedule = object(row.schedule);
    if (!target || typeof target.id !== "string" || typeof target.revision !== "number" ||
        !Number.isSafeInteger(target.revision) ||
        !Array.isArray(schedule?.markers) || typeof row.visit !== "number" ||
        !Number.isSafeInteger(row.visit)) return;
    this.remember(this.pending, row.visit, {
      target: { id: target.id, revision: target.revision },
      schedule: { markers: schedule.markers },
      gain: row.gain as ExposurePlan["gain"],
    });
  }

  private marker(row: Row, clock?: RollingClock) {
    if (!clock || this.run === undefined || row.run !== this.run || typeof row.visit !== "number" ||
        typeof row.marker !== "number" || !Number.isSafeInteger(row.marker) || row.marker < 0 ||
        !Number.isSafeInteger(row.triggerUs) || !Number.isSafeInteger(row.triggerEndUs) ||
        !Number.isSafeInteger(row.status)) return;
    const receivedNs = ns(row.receivedNs);
    const edges = object(row.edges);
    const plan = this.reserved.get(row.visit) ?? this.pending.get(row.visit);
    const marker = plan?.schedule.markers[row.marker];
    if (receivedNs === undefined || !edges || !validEdge(edges.L) || !validEdge(edges.R) ||
        !plan || !Array.isArray(marker?.cameras) || !marker.cameras.length || marker.cameras.length > 2 ||
        marker.cameras.some(eye => eye !== "L" && eye !== "R") ||
        new Set(marker.cameras).size !== marker.cameras.length) return;
    this.matcher.marker(row as unknown as VisitEvent, plan, clock, receivedNs);
  }
}
