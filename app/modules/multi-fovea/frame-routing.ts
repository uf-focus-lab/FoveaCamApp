// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { StreamPayload } from "@lib/orchestrator/client";
import { EXPOSURE_TOLERANCE_US, type GainObservation, type RawFoveaPreview, type RollingTelemetry, type TargetExposure } from "./contract";

type Eye = "L" | "R";
type Image = { eye: Eye; timeUs: number; payload: StreamPayload; raw?: RawFoveaPreview };
type DecodeRaw = (eye: Eye, id: string, input: Omit<RawFoveaPreview, "pipeId"> & { data: ArrayBuffer; digitalGainDb: number },
                  done: (rgba: ArrayBuffer, luma: number) => void) => void;
type View = { eye: Eye; payload: StreamPayload; exposure: TargetExposure };
type Stereo = (id: string, revision: number, left: StreamPayload, right: StreamPayload,
               visit: number, run: number, marker: number) => void;

// The controller marker and the converted image arrive on independent channels.
export class TargetFrames {
  private pending: Image[] = [];
  private status?: RollingTelemetry;
  private epoch = 0;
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
      this.pending = [];
      return;
    }
    for (const [key, { eye, exposure }] of this.views) {
      if (!this.targetFor(exposure, eye)) {
        this.views.delete(key);
        this.gainSampledAt.delete(key);
      }
    }
    this.pending = this.pending.filter(image => !this.route(image));
  }

  receive(eye: Eye, frame: StreamPayload, raw?: RawFoveaPreview) {
    const time = frame.meta?.deviceTimestamp;
    if (!frame.data || !time || !this.status) return;
    const { phase, triggerDelayUs } = this.status;
    // Cameras are configured before the trigger timing is published. Ready
    // the reader during startup, but only hold frames once trigger mode is armed.
    if (phase !== "running" && (phase !== "starting" || triggerDelayUs === undefined)) return;
    if (raw && (frame.channels !== 1 || frame.shape[0] !== raw.height || frame.shape[1] !== raw.width * 3 / 2 ||
        frame.data.byteLength < raw.width * raw.height * 3 / 2)) return;
    const image = { eye, timeUs: Number(time / 1000n), payload: frame, raw };
    if (phase === "running" && this.route(image, true)) return;
    if (this.pending.length >= 4) this.pending.shift();
    image.payload = this.copy(frame);
    this.pending.push(image);
  }

  private targetFor({ id, revision }: TargetExposure, eye: Eye) {
    const { eyeEnabledSince, revisions, targets } = this.status!;
    // An accepted visit keeps its exposure assignment through edits and steering.
    const since = eyeEnabledSince[id]?.[eye];
    if (since === undefined || revision < since || revision > revisions[id]) return;
    return targets.find(t => t.id === id && t.enabled && (t.eyes === "stereo" || t.eyes === eye));
  }

  // The next SHM poll recycles the buffer. Keep only the active pixels.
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
    const { id, endUs } = exposure;
    const focus = this.focus?.();
    if (focus && focus !== id || (this.views.get(eye + id)?.exposure.endUs ?? -Infinity) >= endUs) return;
    return this.targetFor(exposure, eye);
  }

  private route({ eye, timeUs, payload, raw }: Image, borrowed = false) {
    const exposure = this.status!.exposures.find(e => e.eyes.includes(eye) &&
      Math.abs(e.endUs - timeUs) <= EXPOSURE_TOLERANCE_US);
    if (!exposure) return false;
    if (!this.candidate(exposure, eye) || this.status!.exposures.some(e => e !== exposure && e.eyes.includes(eye) &&
        Math.abs(e.endUs - timeUs) <= EXPOSURE_TOLERANCE_US)) return true;
    const owned = borrowed ? this.copy(payload) : payload;
    if (raw && this.decodeRaw) {
      const { width, height, blackLevelPct } = raw;
      const epoch = this.epoch;
      this.decodeRaw(eye, exposure.id, { width, height, blackLevelPct, data: owned.data!,
        digitalGainDb: exposure.gain?.[eye]?.digitalGainDb ?? 0 }, (data, luma) => {
        if (epoch !== this.epoch) return;
        this.deliver(eye, exposure, { data, shape: [height, width], channels: 4,
          meta: { ...owned.meta, gainApplied: true, blackLevelPct } }, luma);
      });
    } else this.deliver(eye, exposure, owned);
    return true;
  }

  private deliver(eye: Eye, exposure: TargetExposure, payload: StreamPayload, rawLuma?: number) {
    const target = this.candidate(exposure, eye);
    if (!target) return;
    const { revisions, tracks } = this.status!;
    const { id, revision, run, visit, marker, paired } = exposure;
    const key = eye + id;
    const gain = exposure.gain?.[eye];
    const routed = gain ? { ...payload, meta: { ...payload.meta, gain,
      targetExposure: { id, revision, run, visit, marker } } } : payload;
    this.views.set(key, { eye, exposure, payload: routed });
    if (revision !== revisions[id] || exposure.steered || this.steering?.() === id) return;
    if (gain?.auto && this.observeGain && exposure.endUs - (this.gainSampledAt.get(key) ?? -Infinity) >= 100_000) {
      const luma = rawLuma ?? this.previewLuma(payload);
      if (luma !== undefined) {
        this.gainSampledAt.set(key, exposure.endUs);
        this.observeGain({ id, revision, run, visit, marker, eye, luma });
      }
    }
    // Preview frames can span edits. Stereo feedback uses the active revision and a single marker.
    if (!target.autoVergence || tracks.some(t => t.id === id && t.status !== "tracking")) return;
    if (target.program.kind === "object" && this.object) {
      if (exposure.wideVergence) this.object(exposure, eye, payload);
      return;
    }
    if (!this.stereo || !paired) return;
    const other = this.views.get((eye === "L" ? "R" : "L") + id)?.exposure;
    if (other?.run === run && other.visit === visit && other.marker === marker)
      this.stereo(id, revision, this.frame(id, "L")!, this.frame(id, "R")!, visit, run, marker);
  }
}
