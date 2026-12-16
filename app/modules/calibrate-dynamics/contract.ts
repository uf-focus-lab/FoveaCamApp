// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { cmd, defineContract } from "@lib/orchestrator/protocol";
import type { origin } from "@lib/controller-codec";
import type { FrequencyBlock } from "./frequency-plan";
import type { ResponseObservation, ResponseResult, Trace } from "./response";
import type { Axis, Spot } from "./analysis";
import type { LiveEstimate, LiveObservation } from "./live-estimate";
import type { LiveEye, LiveSettings } from "./live-plan";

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
  lpfHz: 120;
};

export type WideSpot = Spot & { width: number; height: number };

export type Measurement = {
  center: typeof origin;
  wideSpot: WideSpot | null;
  measured: string;
  rig: RigIdentity;
  settings: LiveSettings;
  sweepUs: number;
  observations: LiveObservation[];
};

export type ResponseDraft = Omit<Measurement, "sweepUs" | "observations"> & ResponseResult & {
  schema: "fovea.mirror-frequency-response/v1";
  status: "draft" | "rejected";
  blocks: FrequencyBlock[];
  observations: ResponseObservation[];
};

export type LiveDraft = LiveEstimate & Measurement & {
  schema: "fovea.mirror-dynamics-live-draft/v1";
  status: "draft";
};

export type RejectedMeasurement = Measurement & {
  schema: "fovea.mirror-dynamics-observations/v1";
  status: "rejected";
  reason: string;
};

export const calibrateDynamics = defineContract({
  state: {},
  telemetry: {
    center: null as typeof origin | null,
    wideSpot: null as WideSpot | null,
    preparedAt: 0 as number,
    blocks: [] as FrequencyBlock[],
    traces: [] as Trace[],
    response: null as ResponseDraft | null,
    observations: [] as LiveObservation[],
    settings: null as LiveSettings | null,
    phase: "idle" as "idle" | "preparing" | "aligning" | "preview" | "scanning" | "restoring" | "fault",
    message: "" as string,
    rig: null as RigIdentity | null,
    sights: {} as Partial<Record<LiveEye, Sight>>,
    progress: null as { axis: Axis; block: number; blocks: number; complete: number; planned: number;
      lit: Record<LiveEye, number>; matched: Record<LiveEye, number>; lastRejection?: string } | null,
    rejected: null as RejectedMeasurement | null,
    draft: null as LiveDraft | null,
  },
  frames: ["alignmentL", "alignmentR",
    ...Array.from({ length: 24 }, (_, i) => [`trail${i}L`, `trail${i}R`, `scan${i}L`, `scan${i}R`] as const).flat()] as const,
  commands: {
    prepare: cmd<LiveSettings>(),
    start: cmd(),
    stop: cmd(),
  },
});
