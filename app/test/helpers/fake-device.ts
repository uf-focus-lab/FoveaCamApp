// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Fakes for motion-node tests. The fake controller's `enabled` follows the
// real one: true from the moment ENABLE is sent until a DISABLE is
// acknowledged. `holdEnable` / `holdDisable` park the next call so a test can
// act while it is in flight; `failEnable` / `failDisable` reject the next
// calls. The fake motion stream records every call.

import { vi } from "vitest";
import type { ExposureRecord, MotionFault, Pose } from "core/Motion";
import type { ProfileGrant } from "@orchestrator/controller";

export interface Deferred {
  resolve(): void;
  reject(error: unknown): void;
}

function deferred(): Deferred & { promise: Promise<void> } {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function makeFakeDevice(opts: { port?: string; serialNumber?: string } = {}) {
  const parkedEnables: Array<Deferred & { promise: Promise<void> }> = [];
  const parkedDisables: Array<Deferred & { promise: Promise<void> }> = [];
  let holdNextEnable = false;
  let holdNextDisable = false;
  let enableFailures = 0;
  let disableFailures = 0;
  const grantListeners = new Set<(grant: ProfileGrant) => void>();

  const c = {
    port: opts.port ?? "/dev/fake",
    serialNumber: opts.serialNumber ?? "fake-controller",
    device: {},
    connected: true,
    enabled: false,
    grant: { profile: "baseline", grant: "notRequested" } as ProfileGrant,
    firmware: { major: 4, minor: 3, patch: 0 },
    bias: 90,
    enable: vi.fn(async () => {
      c.enabled = true;
      if (holdNextEnable) {
        holdNextEnable = false;
        const d = deferred();
        parkedEnables.push(d);
        await d.promise;
      }
      if (enableFailures > 0) {
        enableFailures--;
        throw new Error("Request timeout");
      }
    }),
    disable: vi.fn(async () => {
      if (holdNextDisable) {
        holdNextDisable = false;
        const d = deferred();
        parkedDisables.push(d);
        await d.promise;
      }
      if (disableFailures > 0) {
        disableFailures--;
        throw new Error("Request timeout");
      }
      c.enabled = false;
    }),
    onGrant: vi.fn((cb: (grant: ProfileGrant) => void) => {
      grantListeners.add(cb);
      return () => grantListeners.delete(cb);
    }),
    /** Simulate an ENABLE reply naming a different grant. */
    grantProfile(grant: ProfileGrant) {
      c.grant = grant;
      grantListeners.forEach(cb => cb(grant));
    },
    holdEnable() {
      holdNextEnable = true;
    },
    holdDisable() {
      holdNextDisable = true;
    },
    failEnable(times = 1) {
      enableFailures = times;
    },
    failDisable(times = 1) {
      disableFailures = times;
    },
    enables: parkedEnables as readonly Deferred[],
    disables: parkedDisables as readonly Deferred[],
  };
  return c;
}

export type FakeDevice = ReturnType<typeof makeFakeDevice>;

export function makeFakeMotion() {
  let exposureCb: ((record: ExposureRecord) => void) | null = null;
  let faultCb: ((fault: MotionFault) => void) | null = null;
  let pose: Pose | null = null;
  let nextRequest = 1;
  const m = {
    setCalibration: vi.fn(),
    setLaps: vi.fn(),
    setReadout: vi.fn(),
    setProfile: vi.fn(),
    setTrack: vi.fn((id: number) => id * 100),
    dropTrack: vi.fn(),
    follow: vi.fn(),
    shortfall: vi.fn(() => ({ L: { x: 0, y: 0 }, R: { x: 0, y: 0 } })),
    prepareScan: vi.fn(async () => true),
    scan: vi.fn((): { left: unknown; right: unknown } => ({ left: null, right: null })),
    visits: vi.fn(),
    expose: vi.fn(() => nextRequest++),
    cancelExposure: vi.fn(),
    halt: vi.fn(),
    hold: vi.fn(),
    linkTrack: vi.fn((_id: number, _source: unknown) => vi.fn()),
    linkExposures: vi.fn((_camera: string, _sink: unknown) => vi.fn()),
    linkPose: vi.fn((_eye: string, _sink: unknown) => vi.fn()),
    linkSetpoint: vi.fn((_eye: string, _source: unknown) => vi.fn()),
    onExposure: vi.fn((cb: ((record: ExposureRecord) => void) | null) => {
      exposureCb = cb;
    }),
    onFault: vi.fn((cb: ((fault: MotionFault) => void) | null) => {
      faultCb = cb;
    }),
    poseAt: vi.fn((_hostNs: bigint | number) => pose),
    probe: vi.fn(),
    close: vi.fn(),
    __stall: vi.fn(),
    setPose(next: Pose | null) {
      pose = next;
    },
    emitExposure(record: ExposureRecord) {
      exposureCb?.(record);
    },
    emitFault(fault: MotionFault) {
      faultCb?.(fault);
    },
  };
  return m;
}

export type FakeMotion = ReturnType<typeof makeFakeMotion>;

export function plannerFault(overrides: Partial<MotionFault> = {}): MotionFault {
  return {
    source: "planner",
    kind: "plan",
    lane: null,
    count: 1,
    atUs: 0n,
    atNs: 0n,
    seq: 0,
    value: 0,
    detail: "",
    ...overrides,
  };
}

export function exposureRecord(overrides: Partial<ExposureRecord> = {}): ExposureRecord {
  return {
    id: 1,
    frameId: 1,
    status: "Ok",
    cameras: ["L", "R"],
    origin: "request",
    visitId: null,
    requestId: null,
    triggerUs: 1_000n,
    releaseUs: 1_500n,
    triggerNs: 5_001_000n,
    releaseNs: 5_001_500n,
    plannedOpenUs: 1_000n,
    pulseUs: 500,
    maxLateWriteUs: 0,
    calibrationId: "cal",
    profile: "baseline",
    modelCheck: null,
    left: null,
    right: null,
    ...overrides,
  };
}

/** Let queued promise continuations and zero-delay timers run. */
export const settle = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setTimeout(r, 0));
};
