// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { Worker, type MessagePort } from "node:worker_threads";
import type { CheckerReadout } from "@lib/checker-decoder";
import type { CheckerImage } from "@lib/checker-detail";
import type { DecoderCell } from "@lib/decoder-inspection";
import { prepareDecoderPsf, samePsfSelection, type DecoderPsf, type DecoderPsfFocus } from "@lib/decoder-psf";
import type { FrameSet, KernelFrame } from "./vision-kernel";

const PSF_INTERVAL_MS = 125;
type Side = "L" | "R";
const sides: readonly Side[] = ["L", "R"];

type ObserverParams = {
  enabled?: boolean;
  psf?: boolean;
  psfFocus?: Partial<Record<Side, DecoderPsfFocus | null>>;
  roles?: Partial<Record<Side, { enabled?: boolean }>>;
};

type Sample = {
  image: CheckerImage;
  source: Pick<DecoderPsf, "seq" | "seqExact">;
  focus: DecoderPsfFocus;
  cells: DecoderCell[];
};

type Scope = {
  context: string;
  focus: DecoderPsfFocus;
};
type EyeObserver = {
  worker?: Worker;
  scope?: Scope;
  pending?: Scope;
  sample?: DecoderPsf;
  nextAt: number;
};

/** A dedicated analysis thread. The decoder sends a single exact frame only
 * when credit is free. Work for a newer frame never queues behind this frame. */
export function runDecoderPsfObserver(port: MessagePort) {
  port.on("message", ({ image, cells, source, focus }: Sample) => {
    const measurement = focus.selectedCell && prepareDecoderPsf(image, cells)(focus.selectedCell);
    port.postMessage(measurement ? { ...source, ...focus, tile: measurement.tile } satisfies DecoderPsf : null);
  });
}

export class DecoderPsfObserver {
  private params: ObserverParams = {};
  private readonly eyes = new Map<Side, EyeObserver>();

  constructor(private readonly workerFile: string) {}

  setParams(params: Record<string, unknown>) {
    this.params = { ...this.params, ...params };
    if (!this.params.enabled || !this.params.psf) {
      this.close();
      return;
    }
    for (const [side, eye] of this.eyes) {
      if (this.params.roles && (!this.params.roles[side] || this.params.roles[side]?.enabled === false)) {
        void eye.worker?.terminate();
        this.eyes.delete(side);
      } else if (eye.scope && !this.hasFocus(side, eye.scope.focus)) {
        eye.scope = undefined;
        eye.sample = undefined;
      }
    }
  }

  observe(frames: FrameSet, values: Record<string, unknown>) {
    if (!this.params.enabled || !this.params.psf) return;
    for (const side of sides) {
      const frame = frames[side];
      const readout = values[side] as CheckerReadout | undefined;
      if (!frame || !readout) continue;
      const scope = this.readScope(side, readout);
      let eye = this.eyes.get(side);
      if (!scope) {
        if (eye) {
          eye.scope = undefined;
          eye.sample = undefined;
        }
        continue;
      }
      if (!eye) {
        eye = { nextAt: 0 };
        this.eyes.set(side, eye);
      }
      const previous = eye.scope;
      if (previous?.context !== scope.context || !this.hasFocus(side, previous.focus)) {
        eye.scope = scope;
        eye.sample = undefined;
      }
      if (eye.sample) readout.psf = eye.sample;
      if (eye.pending) continue;
      const now = performance.now();
      if (now < eye.nextAt) continue;
      eye.nextAt = now + PSF_INTERVAL_MS;
      this.offer(eye, frame, readout);
    }
  }

  close() {
    for (const eye of this.eyes.values()) void eye.worker?.terminate();
    this.eyes.clear();
  }

  private readScope(side: Side, readout: CheckerReadout): Scope | undefined {
    const focus = this.params.psfFocus?.[side];
    if (!focus) return;
    if (!readout.ok || !Array.isArray(readout.cells)) return;
    if (!readout.cells.some(cell => samePsfSelection(cell, focus.selectedCell))) return;
    return {
      context: JSON.stringify([readout.source.contextId, readout.source.layoutId]),
      focus,
    };
  }

  private hasFocus(side: Side, previous: DecoderPsfFocus): boolean {
    const focus = this.params.psfFocus?.[side];
    return !!focus && focus.requestId === previous.requestId && samePsfSelection(focus.selectedCell, previous.selectedCell);
  }

  private offer(eye: EyeObserver, frame: KernelFrame, readout: CheckerReadout) {
    const scope = eye.scope;
    if (!scope) return;
    try {
      const worker = eye.worker ?? this.startWorker(eye);
      const { seq, seqExact, mat } = frame;
      const pixels = new Uint8Array(mat);
      const image = { data: pixels, width: mat.shape[1] ?? 0, height: mat.shape[0] ?? 0, channels: mat.channels };
      const sample: Sample = {
        source: { seq, seqExact }, image, focus: scope.focus, cells: readout.cells,
      };
      eye.pending = scope;
      worker.postMessage(sample, [pixels.buffer]);
    } catch (error) {
      this.resetWorker(eye, error);
    }
  }

  private startWorker(eye: EyeObserver): Worker {
    const worker = new Worker(this.workerFile, { workerData: { decoderPsfObserver: true } });
    eye.worker = worker;
    worker.on("message", (sample: DecoderPsf | null) => {
      if (eye.worker !== worker) return;
      const pending = eye.pending;
      eye.pending = undefined;
      if (pending && eye.scope === pending) eye.sample = sample ?? undefined;
    });
    worker.on("error", error => {
      if (eye.worker === worker) this.resetWorker(eye, error);
    });
    worker.on("exit", code => {
      if (eye.worker === worker && [...this.eyes.values()].includes(eye)) this.resetWorker(eye, new Error(`exit ${code}`));
    });
    return worker;
  }

  private resetWorker(eye: EyeObserver, error: unknown) {
    const { worker } = eye;
    eye.worker = undefined;
    eye.pending = undefined;
    eye.sample = undefined;
    eye.nextAt = performance.now() + 1000;
    void worker?.terminate();
    console.warn(`Checker PSF observer: ${String(error)}`);
  }
}
