// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import { Protocol, type CaptureArg } from "core/Controller";
import type { FrameOutcome } from "./controller.js";

export type ScheduledFrameTarget = CaptureArg & {
  minIntervalMs: number;
  postExposureMs?: number;
};

export type FrameRequestPromise = Promise<FrameOutcome> & {
  accepted: Promise<unknown>;
};

export type ScheduledFrameFailure = {
  target: ScheduledFrameTarget;
  error: unknown;
};

interface CaptureSchedulerOptions {
  capture(request: CaptureArg): FrameRequestPromise;
  acceptedTimeoutMs?: number;
  completionTimeoutMs?: number | (() => number);
  onAccepted?(): void;
  onFrame?(frame: FrameOutcome): void;
  onReject?(failure: ScheduledFrameFailure): void;
  onTimeout?(failure: ScheduledFrameFailure): void;
}

export class CaptureScheduler {
  private target: ScheduledFrameTarget | null = null;
  private running = false;
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextAt = 0;

  constructor(private readonly opts: CaptureSchedulerOptions) {}

  setTarget(target: ScheduledFrameTarget | null): void {
    this.target = target;
    this.pump();
  }

  start(): void {
    this.running = true;
    this.pump();
  }

  stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // The MCU may still be waiting to trigger. Keep the capture outstanding
    // until FIN/REJ (or transport loss) before restoring camera free-run.
    return this.inFlight ?? Promise.resolve();
  }

  private pump(): void {
    if (!this.running || this.inFlight || !this.target) return;
    if (this.timer) clearTimeout(this.timer);
    const wait = this.nextAt - performance.now();
    if (wait > 0) {
      this.timer = setTimeout(() => this.pump(), wait);
      return;
    }
    this.timer = null;
    this.issue(this.target);
  }

  private issue(target: ScheduledFrameTarget): void {
    const { cameras, pulseUs, settleUs, minIntervalMs } = target;
    this.nextAt = performance.now() + minIntervalMs;
    const { completionTimeoutMs = 1000, acceptedTimeoutMs = 100 } = this.opts;
    const completionMs = typeof completionTimeoutMs === "function" ? completionTimeoutMs() : completionTimeoutMs;
    let timedOut = false;
    const timed = (phase: string) => {
      if (timedOut || !this.running) return;
      timedOut = true;
      this.opts.onTimeout?.({ target, error: new Error(`Capture ${phase} timed out`) });
    };
    const acceptedTimer = setTimeout(() => timed("ACK"), acceptedTimeoutMs);
    const completionTimer = setTimeout(() => timed("FIN"), completionMs);
    const failed = (error: unknown) => {
      this.nextAt = Math.max(this.nextAt, performance.now() + minIntervalMs);
      if (!this.running || timedOut) return;
      const code = (error as { code?: unknown } | null)?.code;
      const callback = code === Protocol.RejectCode.Timeout ? this.opts.onTimeout : this.opts.onReject;
      callback?.({ target, error });
    };
    // Assign before issuing so stop() called by an outcome observer can
    // await the current capture even if capture() throws synchronously.
    const pending = Promise.withResolvers<void>();
    this.inFlight = pending.promise;
    void (async () => {
      try {
        const capture = this.opts.capture({ cameras, pulseUs, settleUs });
        void capture.accepted.then(() => {
          clearTimeout(acceptedTimer);
          if (this.running && !timedOut && this.inFlight === pending.promise)
            this.opts.onAccepted?.();
        }, () => {});
        const frame = await capture;
        // FIN follows the last strobe fall. A late trigger can use up the
        // send-based interval while the sensor still has to read out.
        const postExposureMs = Math.max(target.postExposureMs ?? 0, this.target?.postExposureMs ?? 0);
        this.nextAt = Math.max(this.nextAt, performance.now() + postExposureMs);
        if (this.running) this.opts.onFrame?.(frame);
      } catch (error) {
        failed(error);
      } finally {
        clearTimeout(acceptedTimer);
        clearTimeout(completionTimer);
        this.inFlight = null;
        pending.resolve();
        this.pump();
      }
    })();
  }

}
