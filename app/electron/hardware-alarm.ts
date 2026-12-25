// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Stands from a sweep that could not confirm the rig disarmed until one does, and
// sweeps again meanwhile (Electron-free). It never blocks anything.
// spec: docs/spec/application/windows.md#not-disarmed

import type { HardwareAlarm, SweepFailure } from "@lib/hardware-alarm";

/** Well above the controller's 3 s lease: a sweep's requests renew it, so closer
 *  sweeps could keep a controller armed that answers late. */
export const RETRY_MS = 10_000;

export interface AlarmDeps {
  /** Ends in `failed` or `confirmed`. */
  sweep(): void;
  /** False while an app instance or a shutdown owns the rig. */
  mayRetry(): boolean;
  changed(alarm: HardwareAlarm | null): void;
  now?(): number;
}

export class HardwareAlarms {
  private alarm: HardwareAlarm | null = null;
  private camerasOwed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: AlarmDeps) {}

  current(): HardwareAlarm | null {
    return this.alarm;
  }

  failed(failure: SweepFailure): void {
    this.camerasOwed = !!failure.cameras;
    this.alarm = {
      reason: [failure.mirrors, failure.cameras].filter(Boolean).join("; ") || "the disarm process ended early",
      since: this.alarm?.since ?? (this.deps.now ?? Date.now)(),
      attempts: (this.alarm?.attempts ?? 0) + 1,
    };
    this.deps.changed(this.alarm);
    this.arm();
  }

  confirmed(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.alarm) return;
    this.alarm = null;
    this.camerasOwed = false;
    this.deps.changed(null);
  }

  /** The controller acknowledged a disable to an app instance. */
  mirrorsConfirmed(): void {
    if (!this.camerasOwed) this.confirmed();
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.deps.mayRetry()) this.deps.sweep();
      else this.arm();
    }, RETRY_MS);
  }
}
