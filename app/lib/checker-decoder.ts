// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.

import type { DecoderPsf, DecoderPsfFocus } from "./decoder-psf";

export type CheckerPoint = { x: number; y: number };
export type CheckerCellId = { row: number; column: number };

export type CheckerTrajectory = {
  /** Direction of the commanded sweep in decoder-frame pixels (+X right, +Y down). */
  scanAxis: CheckerPoint;
  /** Direction of increasing LED indices across the strip. */
  stripAxis?: CheckerPoint;
  rows?: number;
  columns?: number;
};

export type CheckerDecoderOptions = {
  /** Camera, target slot and checker program/trajectory revision supplied by the session. */
  contextId: string;
  trajectory?: CheckerTrajectory;
  /** Other projected directions possible when the source alternates frame flips. */
  trajectoryAlternates?: readonly CheckerTrajectory[];
  selectedCell?: CheckerCellId;
  /** If set, a selection belongs only to this acquired layout. */
  selectedLayoutId?: number;
};

export type CheckerDecoderParams = {
  kind: "mirror-checker";
  enabled?: boolean;
  psf?: boolean;
  psfFocus?: Partial<Record<string, DecoderPsfFocus | null>>;
  roles?: Partial<Record<string, CheckerDecoderOptions & { enabled?: boolean }>>;
};

export type CheckerCell = CheckerCellId & {
  center: CheckerPoint;
  polygon: CheckerPoint[];
  peak: number;
};

export type CheckerProfile = { offset: number; intensity: number }[];

export type CheckerDetail = CheckerCellId & {
  /** Frame-local crop of monochrome counts (max color channel for color sources). */
  crop: { x: number; y: number; width: number; height: number; pixels: Uint8Array };
  /** Unnormalized centerline samples along decoder-frame X and Y axes. */
  xProfile: CheckerProfile;
  yProfile: CheckerProfile;
};

export type CheckerSource = {
  contextId: string;
  layoutId: number;
  width: number;
  height: number;
  originX: number;
  originY: number;
  seq: number;
  seqExact?: string;
  deviceTimestamp?: number;
  deviceTimestampExact?: string;
};

export type CheckerReadout = {
  ok: boolean;
  reason?: "too few spots" | "no scan-aligned lattice";
  source: CheckerSource;
  /** Indices are relative to the acquired lattice and valid within this layout ID. */
  cells: CheckerCell[];
  psf?: DecoderPsf;
  pitch?: { row: number; column: number };
  selected?: CheckerDetail;
};

export type CheckerValues = Partial<Record<string, CheckerReadout>>;

/** The exact decoder input, in the source pipe's original channel layout. */
export type CheckerCapture = {
  role: string;
  readout: CheckerReadout;
  channels: number;
  pixels: Uint8Array | Uint16Array;
  /** Significant bits when a high-depth container carries a narrower source. */
  sourceSignificantBits?: number;
  systemTimestampExact?: string;
};

