// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { MirrorRecord } from "core/Motion";
import type { Spot } from "./analysis";
import type { Block, ChannelFit, FlashObservation, LiveEye, LiveSettings, RingObservation, ToneFit, VoltagePair } from "./study";

/** An interface as the plain object type telemetry carries. */
type Plain<T> = T extends object ? { [K in keyof T]: Plain<T[K]> } : T;
export type Record2 = Plain<MirrorRecord>;

export type Sight = {
  width: number;
  height: number;
  spot?: Spot;
  ready: boolean;
  message: string;
};

export type RigIdentity = {
  controllerSerial: string;
  cameraSerials: Record<LiveEye | "C", string>;
  firmware: string;
  /** The profile the controller granted for the run; null before the
   *  drivers are on. Measurement needs baseline. */
  profile: "baseline" | "lifted" | null;
};

export type WideSpot = Spot & { width: number; height: number };

/** One eye's mirror record: what the controller held, what this run
 *  measured, and the two combined. */
export type EyeRecords = { stored: Record2 | null; measured: Record2 | null; refined: Record2 | null; provisional: boolean };

export type DynamicsResult = {
  schema: "fovea.mirror-dynamics/v2";
  status: "draft" | "rejected";
  measured: string;
  rig: RigIdentity;
  settings: LiveSettings;
  center: VoltagePair;
  wideSpot: WideSpot | null;
  blocks: Block[];
  tones: ToneFit[];
  channels: ChannelFit[];
  issues: string[];
  records: Partial<Record<LiveEye, EyeRecords>>;
  observations: { flashes: FlashObservation[]; rings: RingObservation[] };
};

export const calibrateDynamics = defineContract({
  state: {},
  telemetry: {
    center: null as VoltagePair | null,
    wideSpot: null as WideSpot | null,
    preparedAt: 0 as number,
    blocks: [] as Block[],
    tones: [] as ToneFit[],
    result: null as DynamicsResult | null,
    /** Mirror records on the controller for the leased cameras. */
    stored: null as Partial<Record<LiveEye, Record2>> | null,
    settings: null as LiveSettings | null,
    phase: "idle" as "idle" | "preparing" | "aligning" | "preview" | "scanning" | "restoring" | "fault",
    message: "" as string,
    rig: null as RigIdentity | null,
    sights: {} as Partial<Record<LiveEye, Sight>>,
    progress: null as { block: number; blocks: number; kind: "flash" | "ring";
      flashes: Record<LiveEye, number>; rings: Record<LiveEye, number>; lastRejection?: string } | null,
    /** When the controller last took this result's records. */
    /** The last save: written, or deferred until the drivers are off. */
    saved: null as { at: number; state: "saved" | "pending" } | null,
  },
  frames: ["alignmentL", "alignmentR",
    ...Array.from({ length: 24 }, (_, i) => [`trail${i}L`, `trail${i}R`, `scan${i}L`, `scan${i}R`] as const).flat()] as const,
  commands: {
    prepare: cmd<LiveSettings>(),
    start: cmd(),
    stop: cmd(),
    /** Writes the refined records of these eyes to the controller. */
    save: cmd<{ eyes: LiveEye[] }, void>(),
  },
});
