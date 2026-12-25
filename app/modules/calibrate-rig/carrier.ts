// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The platform through one run: who it is, where it says it stands, and whether
// what it says can still be compared with the poses before.
// spec: docs/spec/application/calibrate-rig.md#platform

import { ConnectorError, connectorError } from "@lib/connector/types";
import type { PlatformAngles, PlatformReport } from "@lib/platform";
import type { PlatformTurn } from "@lib/rig-model";
import type { PlatformDatum, PlatformLink, PlatformReached, PlatformStep } from "@orchestrator/platform-link";
import type { PlatformNote } from "./contract";

const RAD = Math.PI / 180, TURN = 2 * Math.PI;
const SUPERSEDED_RETRY_MS = 100;

/** Ends the run: the platform, the mirrors or the operator. */
export class RunFault extends ConnectorError {}

/** Where the rig stands for one pose. */
export interface Stand {
  command: PlatformTurn;
  /** Its angles have nothing in common with those of the first poses. */
  byHand: boolean;
  /** What the evidence keeps. */
  report: PlatformReport | null;
  reached: PlatformReached | null;
}

const idOf = (report: PlatformReport | null) => (typeof report?.id === "string" ? report.id : null);
const datumOf = (report: PlatformReport | null) => (report?.datum as PlatformDatum | undefined) ?? null;
const sameDatum = (a: PlatformDatum | null, b: PlatformDatum | null) => a?.count === b?.count && a?.at === b?.at;
const rollOf = (from: unknown) => (from as { roll?: number } | undefined)?.roll ?? NaN;

/** One full motor step at the crank that has the largest, rad; undefined when any of them does not tell. */
export function fullStepOf(steps: unknown): number | undefined {
  if (!Array.isArray(steps) || !steps.length) return undefined;
  const turns = (steps as PlatformStep[]).map(({ perRev, microsteps }) => (TURN * (microsteps ?? NaN)) / Math.abs(perRev));
  return turns.every(t => t > 0 && t < Infinity) ? Math.max(...turns) : undefined;
}

/** `first`: its report as the run begins, null when it gives none. */
export function createCarrier(platform: PlatformLink, first: PlatformReport | null, sleep: (ms: number) => Promise<void>) {
  let known = first, id = idOf(first), datum = datumOf(first), snaps = Array.isArray(first?.steps), byHand = false, stood = false;

  /** A move replaced by someone else's is sent again once; the second `superseded` is the caller's to yield to. */
  async function arrive<T>(move: () => Promise<T>): Promise<T> {
    try {
      return await move();
    } catch (error) {
      if (connectorError(error).code !== "superseded") throw error;
      await sleep(SUPERSEDED_RETRY_MS);
      return await move();
    }
  }

  return {
    get id() {
      return id;
    },
    fullStep: fullStepOf(first?.steps),
    get notes(): PlatformNote[] {
      return [...(byHand ? ["datum_changed" as const] : []), ...(snaps ? [] : ["snap_unsupported" as const]), ...(id === null ? ["unidentified" as const] : [])];
    },
    async moveTo(to: PlatformAngles, signal: AbortSignal): Promise<void> {
      await arrive(() => platform.moveTo(to, signal));
    },
    /** To a pose of the run; where it says it came to rest when it tells. */
    async poseAt(to: PlatformAngles, signal: AbortSignal): Promise<PlatformReached | null> {
      const reached = snaps ? await arrive(() => platform.snapTo(to, signal)) : (await arrive(() => platform.moveTo(to, signal)), null);
      snaps &&= platform.snaps;
      return reached;
    },
    /** Rejects with a `RunFault` when another platform answers, and with the platform's own fault when it cannot tell its datum. */
    async stand(asked: PlatformAngles, reached: PlatformReached | null, signal: AbortSignal, count: (error: ConnectorError) => void): Promise<Stand> {
      let report: PlatformReport | null = null;
      try {
        report = await platform.describe(signal);
      } catch (error) {
        if (signal.aborted || datum) throw error;
        count(connectorError(error));
      }
      if (!known && report) [known, id, datum] = [report, idOf(report), datumOf(report)];
      if (report && idOf(report) !== id) throw new RunFault("platform_changed", `${platform.name} was ${id ?? "unidentified"} and is now ${idOf(report) ?? "unidentified"}.`);
      if (report && !sameDatum(datumOf(report), datum)) {
        datum = datumOf(report);
        byHand ||= stood;
      }
      stood = true;
      if (byHand) return { command: [0, 0], byHand, report, reached };
      const told = [reached, report].find(a => Number.isFinite(a?.pan) && Number.isFinite(a?.tilt)) ?? asked;
      const roll = rollOf(reached?.pose) - rollOf(report?.zero), at = [told.pan! * RAD, told.tilt! * RAD] as const;
      return { command: Number.isFinite(roll) ? [...at, roll * TURN] : at, byHand, report, reached };
    },
  };
}
export type Carrier = ReturnType<typeof createCarrier>;
