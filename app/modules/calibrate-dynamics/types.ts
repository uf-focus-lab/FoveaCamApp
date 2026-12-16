// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { PulseSettings, PulseBatch } from "./clock";

export interface DynamicsFrame {
  eye: "L" | "R";
  run?: number;
  visit: number;
  marker: number;
  sweep?: "rise" | "fall";
  frameSeq: number;
  targetId: string;
  pass?: number;
  durationUs: number;
  strobeDelayUs?: number;
  endDelayUs?: number;
  timeline?: {
    plannedStartUs: number; waveformUs: number; periodUs: number; axisDeg?: number;
    startedUs?: number; triggerUs: number; triggerEndUs: number; riseUs: number; fallUs: number;
  };
  /** Differential command volts, timed from measured exposure opening. */
  command: { us: number; x: number; y: number }[];
}

export interface DynamicsRaster {
  width: number;
  height: number;
  max: number;
  pixels: Uint16Array;
}

export interface DynamicsSource {
  name: string;
  frames: DynamicsFrame[];
  load(index: number): Promise<DynamicsRaster>;
  recover?(settings: PulseSettings): Promise<PulseBatch>;
  close?(): void;
}
