// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The one connected accessory that carries the rig, as every sequence drives it.
// spec: docs/spec/application/calibrate-extrinsic.md#platform-sequences

import { ConnectorError, connectorError, type SessionConnectors } from "@lib/connector/types";
import type { PlatformAngles, PlatformBox, PlatformReport } from "@lib/platform";
import { DESCRIBE_COMMAND } from "./accessories";

const REPLY_TIMEOUT_MS = 2_000;
const MOVE_LIMITS = { ackMs: 1_000, doneMs: 60_000 };
/** It answers only once it stands still. */
const STOP_TIMEOUT_MS = 10_000;
const CANNOT_SNAP = ["unsupported", "invalid_args"], SNAPS_OUTSIDE = ["out_of_envelope", "out_of_range"];

/** Changes with every `zero` and `home`; `count` alone starts again with the platform's page. */
export type PlatformDatum = { count: number; at: number };
/** One motor: steps from the homing datum, and per turn of its crank with reduction and microsteps. */
export type PlatformStep = { counts: number; perRev: number; microsteps: number | null };
/** Where a snapped move came to rest. */
export type PlatformReached = PlatformAngles & {
  /** Absolute, in revolutions. */
  pose?: { heading: number; pitch: number; roll: number };
  quaternion?: number[];
  steps?: PlatformStep[];
};

export interface PlatformLink {
  readonly name: string;
  readonly connected: boolean;
  /** Resolves once it stands there. */
  moveTo(to: PlatformAngles, signal: AbortSignal): Promise<void>;
  /** False once it refused or ignored `snap`. */
  readonly snaps: boolean;
  /** Like `moveTo`, to the pose nearest to it with every motor on a whole full step, and tells which. Null when it went without: it cannot snap, or not there. */
  snapTo(to: PlatformAngles, signal: AbortSignal): Promise<PlatformReached | null>;
  /** Null when it names none. */
  limits(signal: AbortSignal): Promise<PlatformBox | null>;
  /** Null when it does not describe itself. */
  describe(signal: AbortSignal): Promise<PlatformReport | null>;
  /** Halts it if it can, and waits until it stands still; never rejects. */
  stop(): Promise<void>;
}

/** Throws `no_platform`, `ambiguous_platform`, or `unavailable` with the platform's reason. */
export function findPlatform(connectors: () => SessionConnectors): PlatformLink {
  const platforms = connectors().peers().filter(p => p.list.some(c => c.name === "moveTo"));
  if (!platforms.length) throw new ConnectorError("no_platform", "No connected accessory offers moveTo.");
  if (platforms.length > 1)
    throw new ConnectorError("ambiguous_platform", `Several accessories offer moveTo: ${platforms.map(p => p.peer).join(", ")}.`);
  const { peer: name, list } = platforms[0]!;
  const reason = list.find(c => c.name === "moveTo")!.unavailable;
  if (reason !== null) throw new ConnectorError("unavailable", `${name}: ${reason}`);
  const offers = (command: string) => list.some(c => c.name === command);
  let snaps = true;
  const link: PlatformLink = {
    name,
    get connected() {
      return connectors().peers().some(p => p.peer === name);
    },
    async moveTo(to, signal) {
      await connectors().invoke(`${name}.moveTo`, to, { ...MOVE_LIMITS, signal });
    },
    get snaps() {
      return snaps;
    },
    async snapTo(to, signal) {
      if (snaps) {
        try {
          const reached = await connectors().invoke<PlatformReached | null | undefined>(`${name}.moveTo`, { ...to, snap: "full" }, { ...MOVE_LIMITS, signal });
          snaps = Number.isFinite(reached?.pan) && Number.isFinite(reached?.tilt);
          return snaps ? reached! : null;
        } catch (error) {
          const { code } = connectorError(error);
          if (signal.aborted || ![...CANNOT_SNAP, ...SNAPS_OUTSIDE].includes(code)) throw error;
          snaps = !CANNOT_SNAP.includes(code);
        }
      }
      await link.moveTo(to, signal);
      return null;
    },
    async limits(signal) {
      return offers("limits") ? connectors().invoke<PlatformBox>(`${name}.limits`, undefined, { doneMs: REPLY_TIMEOUT_MS, signal }) : null;
    },
    async describe(signal) {
      return offers(DESCRIBE_COMMAND) ? connectors().invoke<PlatformReport>(`${name}.${DESCRIBE_COMMAND}`, undefined, { doneMs: REPLY_TIMEOUT_MS, signal }) : null;
    },
    async stop() {
      if (offers("stop") && link.connected)
        await connectors().invoke(`${name}.stop`, undefined, { doneMs: STOP_TIMEOUT_MS }).catch(() => {});
    },
  };
  return link;
}
