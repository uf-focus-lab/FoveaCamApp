// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { PulseSettings, PulseBatch } from "./clock";

export interface DynamicsFrame {
  eye: "L" | "R";
  /** Both eyes of a stereo exposure share it. */
  exposureId: number;
  frameSeq: number;
  targetId: string;
  durationUs: number;
  /** Strobe edges, host µs. */
  strobe?: { riseUs: number; fallUs: number };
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
