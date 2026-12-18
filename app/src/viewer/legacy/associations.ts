// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Frame-to-exposure matching as the pre-4.0.0 multi-fovea recorder ran it.

/** A controller visit event as journaled by protocol 3.x recordings. */
export interface VisitEvent {
  kind: "started" | "finished" | "cancelled" | "fault" | "marker";
  run: number;
  visit: number;
  marker: number | null;
  atUs: number;
  status: number;
  frameId: number;
  triggerUs: number;
  triggerEndUs: number;
  edges: Partial<Record<"L" | "R", { riseUs: number; fallUs: number }>>;
  pose: number[];
  invalidReason?: string;
}

export interface RollingClock {
  offsetNs: bigint;
  toleranceUs: number;
  maxSkewUs: number;
}

export type ExposurePlan = {
  target: { id: string; revision: number };
  schedule: { markers: { cameras: ("L" | "R")[] }[] };
};

type Eye = "L" | "R";
type Frame = { eye: Eye; frameSeq: number; tNs: bigint; logTimeNs: bigint; claims: number };
type Exposure = {
  event: VisitEvent;
  clock: RollingClock;
  targetId: string;
  revision: number;
  endNs: bigint;
  eyes: { eye: Eye; candidates: Frame[] }[];
};

const MAX_PENDING = 128;

function invalidEvidence(event: VisitEvent, eye: Eye) {
  if (event.invalidReason) return event.invalidReason;
  if (event.status || event.triggerUs <= 0 || event.triggerEndUs <= event.triggerUs) return "invalid trigger";
  const edge = event.edges[eye];
  if (!edge || edge.riseUs < event.triggerUs || edge.fallUs <= edge.riseUs) return "invalid strobe";
  return null;
}

function strobeSkewUs({ L, R }: VisitEvent["edges"]) {
  return L && R ? Math.max(Math.abs(L.riseUs - R.riseUs), Math.abs(L.fallUs - R.fallUs)) : null;
}

export class VisitAssociations {
  private readonly frames: Frame[] = [];
  private readonly exposures: Exposure[] = [];

  constructor(private readonly emit: (event: {
    kind: "association" | "stereo"; run: number; visit: number; marker: number | null;
    [key: string]: unknown;
  }) => void) {}

  marker(event: VisitEvent, plan: ExposurePlan, clock: RollingClock) {
    if (event.marker === null || !Number.isSafeInteger(event.triggerEndUs)) return;
    const marker = plan.schedule.markers[event.marker];
    if (!marker) return;
    const exposure: Exposure = {
      event, clock, targetId: plan.target.id, revision: plan.target.revision,
      endNs: clock.offsetNs + BigInt(event.triggerEndUs) * 1000n,
      eyes: marker.cameras.map(eye => ({ eye, candidates: [] })),
    };
    for (const frame of this.frames) this.compare(exposure, frame);
    this.exposures.push(exposure);
    if (this.exposures.length > MAX_PENDING) this.resolve(this.exposures.shift()!);
  }

  frame(stream: string, frameSeq: number, tNs: bigint, logTimeNs: bigint) {
    if ((stream !== "left" && stream !== "right") || tNs <= 0n || tNs === logTimeNs) return;
    const frame: Frame = { eye: stream === "left" ? "L" : "R", frameSeq, tNs, logTimeNs, claims: 0 };
    for (const exposure of this.exposures) this.compare(exposure, frame);
    this.frames.push(frame);
    if (this.frames.length > MAX_PENDING) this.frames.shift();
  }

  drain() {
    for (const exposure of this.exposures) this.resolve(exposure);
    this.exposures.length = 0;
    this.frames.length = 0;
  }

  // Write notices and controller events arrive independently. A match must
  // be unique in both directions.
  private compare(exposure: Exposure, frame: Frame) {
    if (Math.abs(Number(frame.tNs - exposure.endNs)) > exposure.clock.toleranceUs * 1000) return;
    const expected = exposure.eyes.find(e => e.eye === frame.eye);
    if (expected) {
      frame.claims++;
      expected.candidates.push(frame);
    }
  }

  private resolve({ event, clock, targetId, revision, endNs, eyes }: Exposure) {
    const { run, visit, marker, edges } = event;
    const id = { run, visit, marker, targetId, revision };
    let matched = 0;
    for (const { eye, candidates } of eyes) {
      const [frame] = candidates;
      const reason = invalidEvidence(event, eye) ?? (!frame ? "no frame within tolerance"
        : candidates.length !== 1 || frame.claims !== 1 ? "ambiguous timestamp" : null);
      if (!reason) matched++;
      this.emit({
        kind: "association", ...id, eye, stream: eye === "L" ? "left" : "right",
        triggerEndNs: endNs, method: "trigger-width-end", reason,
        frameSeq: reason ? null : frame.frameSeq, logTimeNs: reason ? null : frame.logTimeNs,
        residualUs: reason ? null : Number(frame.tNs - endNs) / 1000,
      });
    }
    if (eyes.length === 2) {
      const skewUs = strobeSkewUs(edges);
      this.emit({ kind: "stereo", ...id, skewUs,
        paired: matched === 2 && skewUs !== null && skewUs <= clock.maxSkewUs });
    }
  }
}
