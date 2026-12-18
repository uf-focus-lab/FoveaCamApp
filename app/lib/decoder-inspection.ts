// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { PreviewCaptureFrame } from "./capture-preview";
import type { CheckerCellId, CheckerPoint } from "./checker-decoder";
import type { Serializable } from "./orchestrator/protocol";
import type { ScanProfile, ScanScopeTelemetry } from "../modules/mirror-link/contract";
import type { TriggeredTiming } from "../modules/mirror-link/exposure";

export type DecoderCellId = CheckerCellId;
export type DecoderCell = DecoderCellId & {
  center: CheckerPoint;
  polygon: CheckerPoint[];
};

export type DecoderInspectionRequest = {
  kind: "pixels" | "checker";
  frame: PreviewCaptureFrame;
  previewInverted: boolean;
  cells: DecoderCell[];
  selectedCell: DecoderCellId | null;
  /** The decode and the displayed raster travel independently. */
  decoderSource?: Serializable;
  decoderReadout?: Serializable;
};

/** The scan program running when the raster was frozen. */
export type FrozenDecoderScan = {
  state: ScanProfile;
  scope: ScanScopeTelemetry;
  timed: boolean;
  exposure: TriggeredTiming | null;
  /** Kernel shape, phase anchor, exposures and the last exposure record. */
  program: Serializable;
  provenance: {
    scope: "applied-at-freeze";
    exact_frame_match: false;
    captured_at_ns: string;
    revision: number;
    run_id: number;
  };
};

export type DecoderInspection = Omit<DecoderInspectionRequest, "frame"> & {
  id: number;
  source: {
    width: number;
    height: number;
    seq?: number;
    seqExact?: string;
    deviceTimestampExact?: string;
    systemTimestampExact?: string;
  };
  channels: number;
  pixels: Uint8Array;
  scan: FrozenDecoderScan | null;
  metadata: Serializable;
};
