// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { StreamPayload } from "@lib/orchestrator/client";
import { ExposureJoin } from "@lib/exposure-record";
import type { ExposureRecord } from "core/Motion";
import type { MotionExposureRecord } from "@src/viewer/motion-record";
import type { GainObservation, RawFoveaPreview, RollingTelemetry, TargetExposure } from "./contract";
import type { Eye } from "@lib/eyes";
import type { Stages } from "@lib/surface/stages";

type Held = { payload: StreamPayload; raw?: RawFoveaPreview; blackLevelPct: number };

/** The digital gain a displayed frame still lacks. */
export const gainStages = ({ meta }: StreamPayload): Stages =>
  meta?.gain?.digitalGainDb && !meta.gainApplied ? { gainDb: meta.gain.digitalGainDb, black: (meta.blackLevelPct ?? 0) / 100 } : {};

type DecodeRaw = (eye: Eye, id: string, input: Omit<RawFoveaPreview, "pipeId"> & { data: ArrayBuffer; digitalGainDb: number; blackLevelPct: number },
                  done: (rgba: ArrayBuffer, luma: number) => void) => void;
type View = { eye: Eye; payload: StreamPayload; exposure: TargetExposure };
type Stereo = (id: string, revision: number, left: StreamPayload, right: StreamPayload, exposureId: number) => void;

const STREAMS = { L: "left", R: "right" } as const;
const EYE_OF: Record<string, Eye> = { left: "L", right: "R" };
/** Frames waiting for their exposure record, per eye. */
const HELD_FRAMES = 6;
/** Exposure records kept for frames still on their way. */
const KNOWN_EXPOSURES = 64;

const nowNs = () => BigInt(Math.round(performance.now() * 1e6));

// Each fovea frame meets its exposure record through the recorder's join:
// in order per eye, anchored and verified by the strobe.
export class TargetFrames {
  private status?: RollingTelemetry;
  private epoch = 0;
  private join = this.createJoin();
  private fed = -1;
  private readonly exposures = new Map<number, TargetExposure>();
  private readonly held: Record<Eye, Map<number, Held>> = { L: new Map(), R: new Map() };
  private readonly lumaHistogram = new Uint32Array(64);
  private readonly gainSampledAt = new Map<string, number>();

  constructor(
    private readonly views: Map<string, View>,
    private readonly focus?: () => string | null | undefined,
    private readonly stereo?: Stereo,
    private readonly steering?: () => string | null | undefined,
    private readonly observeGain?: (observation: GainObservation) => void,
    private readonly decodeRaw?: DecodeRaw,
    private readonly object?: (exposure: TargetExposure, eye: Eye, payload: StreamPayload) => void,
  ) {}

  private createJoin() {
    return new ExposureJoin({ streams: STREAMS, post: record => this.matched(record) });
  }

  frame(id: string, eye: Eye) {
    return this.views.get(eye + id)?.payload ?? null;
  }

  sync(status: RollingTelemetry) {
    this.status = status;
    if (status.phase === "starting") return;
    if (status.phase !== "running") {
      this.epoch++;
      this.views.clear();
      this.gainSampledAt.clear();
      this.exposures.clear();
      this.held.L.clear();
      this.held.R.clear();
      this.join = this.createJoin();
      this.fed = -1;
      return;
    }
    for (const [key, { eye, exposure }] of this.views) {
      if (!this.targetFor(exposure, eye)) {
        this.views.delete(key);
        this.gainSampledAt.delete(key);
      }
    }
    const now = nowNs();
    for (const exposure of status.exposures) {
      const { id } = exposure.record;
      if (id <= this.fed) continue;
      this.fed = id;
      this.exposures.set(id, exposure);
      if (this.exposures.size > KNOWN_EXPOSURES) this.exposures.delete(this.exposures.keys().next().value!);
      this.join.addRecord(exposure.record as ExposureRecord, now);
    }
    this.join.flush(now);
  }

  receive(eye: Eye, frame: StreamPayload, raw?: RawFoveaPreview, blackLevelPct = 0) {
    const tNs = frame.meta?.deviceTimestamp;
    const seq = frame.meta?.seq;
    if (!frame.data || !tNs || seq === undefined || !this.status) return;
    const { phase } = this.status;
    if (phase !== "running" && phase !== "starting") return;
    if (raw && (frame.channels !== 1 || frame.shape[0] !== raw.height || frame.shape[1] !== raw.width * 3 / 2 ||
        frame.data.byteLength < raw.width * raw.height * 3 / 2)) return;
    const held = this.held[eye];
    // The next SHM poll recycles the buffer.
    held.set(seq, { payload: this.copy(frame), raw, blackLevelPct });
    if (held.size > HELD_FRAMES) held.delete(held.keys().next().value!);
    this.join.addFrame({ stream: STREAMS[eye], seq, logTimeNs: tNs, tNs }, nowNs());
  }

  private matched({ stream, sequence, exposureId }: MotionExposureRecord) {
    const eye = EYE_OF[stream];
    const held = eye && this.held[eye].get(sequence);
    if (!held) return;
    this.held[eye].delete(sequence);
    const exposure = this.exposures.get(exposureId);
    if (exposure && exposure.record.status === "Ok") this.route(eye, exposure, held);
  }

  private targetFor({ id, revision }: TargetExposure, eye: Eye) {
    const { eyeEnabledSince, revisions, targets } = this.status!;
    // An accepted visit keeps its exposure assignment through edits and steering.
    const since = eyeEnabledSince[id]?.[eye];
    if (since === undefined || revision < since || revision > revisions[id]) return;
    return targets.find(t => t.id === id && t.enabled && (t.eyes === "stereo" || t.eyes === eye));
  }

  private copy({ shape, channels, meta, data }: StreamPayload) {
    return { shape, channels, meta, data: data!.slice(0, shape[0] * shape[1] * channels) };
  }

  private previewLuma({ data, shape, channels }: StreamPayload) {
    if (!data || channels !== 4) return;
    const [height, width] = shape;
    const histogram = this.lumaHistogram;
    histogram.fill(0);
    const pixels = new Uint8Array(data);
    let count = 0;
    for (let y = 0; y < height; y += 8) {
      for (let x = 0; x < width; x += 8) {
        const i = 4 * (y * width + x);
        const luma = (54 * pixels[i] + 183 * pixels[i + 1] + 19 * pixels[i + 2]) >>> 8;
        histogram[luma >>> 2]++;
        count++;
      }
    }
    let remaining = Math.ceil(count * 0.90);
    for (let i = 0; i < histogram.length; i++) {
      remaining -= histogram[i];
      if (remaining <= 0) return Math.min(255, i * 4 + 2) / 255;
    }
  }

  private candidate(exposure: TargetExposure, eye: Eye) {
    if (this.status?.phase !== "running") return;
    const focus = this.focus?.();
    if (focus && focus !== exposure.id ||
        (this.views.get(eye + exposure.id)?.exposure.record.id ?? -Infinity) >= exposure.record.id) return;
    return this.targetFor(exposure, eye);
  }

  private route(eye: Eye, exposure: TargetExposure, { payload, raw, blackLevelPct }: Held) {
    if (!this.candidate(exposure, eye)) return;
    if (raw && this.decodeRaw) {
      const { width, height } = raw;
      const epoch = this.epoch;
      this.decodeRaw(eye, exposure.id, { width, height, blackLevelPct, data: payload.data!,
        digitalGainDb: exposure.gain?.[eye]?.digitalGainDb ?? 0 }, (data, luma) => {
        if (epoch !== this.epoch) return;
        this.deliver(eye, exposure, { data, shape: [height, width], channels: 4,
          meta: { ...payload.meta, gainApplied: true, blackLevelPct } }, luma);
      });
    } else this.deliver(eye, exposure, blackLevelPct ? { ...payload, meta: { ...payload.meta, blackLevelPct } } : payload);
  }

  private deliver(eye: Eye, exposure: TargetExposure, payload: StreamPayload, rawLuma?: number) {
    const target = this.candidate(exposure, eye);
    if (!target) return;
    const { revisions, tracks } = this.status!;
    const { id, revision, paired } = exposure;
    const exposureId = exposure.record.id;
    const key = eye + id;
    const gain = exposure.gain?.[eye];
    const meta = { ...payload.meta, ...(gain && { gain }), ...(exposure.trackLost && { trackLost: true }) };
    const routed = gain || exposure.trackLost ? { ...payload, meta } : payload;
    this.views.set(key, { eye, exposure, payload: routed });
    // A frame at a lost track's held aim measures nothing about the target.
    if (revision !== revisions[id] || exposure.steered || exposure.trackLost || this.steering?.() === id) return;
    if (gain?.auto && this.observeGain && exposureId - (this.gainSampledAt.get(key) ?? -Infinity) >= 4) {
      const luma = rawLuma ?? this.previewLuma(payload);
      if (luma !== undefined) {
        this.gainSampledAt.set(key, exposureId);
        this.observeGain({ id, revision, exposureId, eye, luma });
      }
    }
    // Stereo feedback uses the active revision and one exposure of both eyes.
    if (!target.autoVergence || tracks.some(t => t.id === id && t.status !== "tracking")) return;
    if (target.program.kind === "object" && this.object) {
      if (exposure.wideVergence) this.object(exposure, eye, payload);
      return;
    }
    if (!this.stereo || !paired) return;
    const other = this.views.get((eye === "L" ? "R" : "L") + id)?.exposure;
    if (other?.record.id === exposureId)
      this.stereo(id, revision, this.frame(id, "L")!, this.frame(id, "R")!, exposureId);
  }
}
