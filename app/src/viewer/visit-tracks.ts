import { VisitReconstruction } from "./visit-reconstruction.js";
import { VisitLifetime, type VisitInterval } from "./visit-lifetime.js";
import type { FoveaChannel } from "./source.js";

type Row = Record<string, unknown>;
type FrameRef = { logTime: bigint; sequence: number; availableAt: bigint; stereo: boolean };
type Claim = Omit<FrameRef, "availableAt" | "stereo"> & { stream: string; target: string; role: "left" | "right" };
export type VisitTrack = {
  channel: FoveaChannel;
  raw: FoveaChannel;
  frames: FrameRef[];
  intervals?: VisitInterval[];
};

export const visitAttachment = /^visits(?:\.\d+)?\.jsonl$/;
const key = (...parts: unknown[]) => JSON.stringify(parts);
const frameKey = (row: Row) => key(row.stream, row.logTimeNs, row.frameSeq);
const markerKey = (row: Row) => key(row.run, row.visit, row.marker);

export class VisitTrackResolver {
  private valid = false;
  private readonly lifetime = new VisitLifetime();
  private readonly reconstruction = new VisitReconstruction();
  private readonly recorded = new Set<string>();
  private readonly stereo = new Map<string, Row>();
  private readonly associations = new Map<string, Row[]>();
  private readonly labels = new Map<string, string>();

  addPart(data: Uint8Array): void {
    for (const line of new TextDecoder().decode(data).split("\n")) {
      // Reservations and controller diagnostics can be much larger than the
      // join rows. The recorder serializes one complete object per line.
      if (!/"kind"\s*:\s*"(checkpoint|roster|recorded|association|stereo|rolling|rolling-clock|planned|reserved|marker)"/.test(line))
        continue;
      const row = JSON.parse(line) as Row;
      this.reconstruction.addRow(row);
      switch (row.kind) {
        case "checkpoint":
          this.valid = row.schema === "fovea.visits/v1";
          if (this.valid) {
            this.addLabels(row.targets);
            this.lifetime.add(row);
          }
          break;
        case "roster":
          if (this.valid) this.lifetime.add(row);
          this.addLabels(row.targets);
          break;
        case "recorded":
          if (this.valid) this.lifetime.add(row);
          this.recorded.add(frameKey(row));
          break;
        case "stereo":
          this.stereo.set(markerKey(row), row);
          break;
        case "association": {
          const id = markerKey(row);
          const previous = this.associations.get(id);
          if (previous) previous.push(row);
          else this.associations.set(id, [row]);
          break;
        }
      }
    }
  }

  private addLabels(targets: unknown): void {
    if (!Array.isArray(targets)) return;
    for (const target of targets as Row[]) {
      if (typeof target.id === "string" && typeof target.label === "string")
        this.labels.set(target.id, target.label);
    }
  }

  applyBounds(tracks: readonly VisitTrack[], start: bigint, end: bigint): void {
    for (const track of tracks) {
      const { targetId, eye } = track.channel.metadata;
      track.intervals = this.lifetime.intervals(targetId!, eye!, start, end);
    }
  }

  resolve(rawChannels: readonly FoveaChannel[]): VisitTrack[] {
    if (!this.valid) return [];
    const reconstructed = this.reconstruction.resolve();
    const preferred = Map.groupBy(reconstructed.associations, markerKey);
    for (const [id, rows] of preferred) {
      this.associations.set(id, rows);
      this.stereo.delete(id);
    }
    for (const row of reconstructed.stereo) this.stereo.set(markerKey(row), row);
    const claims: (Claim & FrameRef)[] = [];
    const duplicates = new Map<string, number>();
    const claimGroups: Claim[][] = [];
    for (const [id, rows] of this.associations) {
      const stereo = this.stereo.get(id);
      const group: Claim[] = [];
      for (const row of rows) {
        const role = row.eye === "L" ? "left" : row.eye === "R" ? "right" : null;
        if (!role || row.stream !== role || row.reason || typeof row.targetId !== "string" ||
            typeof row.logTimeNs !== "string" || !/^\d+$/.test(row.logTimeNs) ||
            typeof row.frameSeq !== "number" || !this.recorded.has(frameKey(row))) continue;
        const frame: Claim = { stream: role, target: row.targetId, role,
          logTime: BigInt(row.logTimeNs), sequence: row.frameSeq };
        group.push(frame);
        const identity = key(frame.stream, row.logTimeNs, frame.sequence);
        duplicates.set(identity, (duplicates.get(identity) ?? 0) + 1);
      }
      if (stereo) {
        if (stereo.paired !== true || rows.length !== 2 || group.length !== 2 ||
            group[0]!.role === group[1]!.role ||
            rows.some(row => row.targetId !== stereo.targetId || row.revision !== stereo.revision)) continue;
      } else if (rows.length !== 1 || group.length !== 1) continue;
      claimGroups.push(group);
    }
    for (const group of claimGroups) {
      if (group.some(frame => duplicates.get(key(frame.stream, String(frame.logTime), frame.sequence)) !== 1))
        continue;
      const availableAt = group.reduce((max, frame) => frame.logTime > max ? frame.logTime : max, 0n);
      claims.push(...group.map(frame => ({ ...frame, availableAt, stereo: group.length === 2 })));
    }
    const output = new Map<string, VisitTrack>();
    let nextId = Math.max(0, ...rawChannels.map(c => c.id)) + 1;
    const rawByTopic = new Map(rawChannels.map(c => [c.topic, c]));
    for (const claim of claims) {
      const raw = rawByTopic.get(claim.stream);
      if (!raw) continue;
      const topic = `fovea/${encodeURIComponent(claim.target)}/${claim.role}`;
      let track = output.get(topic);
      if (!track) {
        track = {
          raw, frames: [],
          channel: { ...raw, id: nextId++, topic, metadata: {
            ...raw.metadata, targetId: claim.target,
            targetLabel: this.labels.get(claim.target) ?? claim.target, eye: claim.role,
          } },
        };
        output.set(topic, track);
      }
      track.frames.push({
        logTime: claim.logTime, sequence: claim.sequence, availableAt: claim.availableAt, stereo: claim.stereo,
      });
    }
    return [...output.values()].sort((a, b) => a.channel.topic.localeCompare(b.channel.topic)).map(track => {
      track.frames.sort((a, b) => a.availableAt < b.availableAt ? -1 : a.availableAt > b.availableAt ? 1 : 0);
      return track;
    });
  }
}

export function visitFrameAfter(track: VisitTrack, tNs: bigint): FrameRef | undefined {
  return track.frames[visitFrameBoundary(track, tNs - 1n)];
}
export function latestVisitFrame(track: VisitTrack, tNs: bigint): FrameRef | undefined {
  return track.frames[visitFrameBoundary(track, tNs) - 1];
}
function visitFrameBoundary(track: VisitTrack, tNs: bigint): number {
  let lo = 0;
  let hi = track.frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (track.frames[mid]!.availableAt <= tNs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
