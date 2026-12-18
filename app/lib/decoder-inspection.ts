// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { PreviewCaptureFrame } from "./capture-preview";
import type { CheckerCellId, CheckerPoint } from "./checker-decoder";
import type { Serializable } from "./orchestrator/protocol";
import type { Pos } from "./controller-codec";
import type { ScanProfile, ScanScopeTelemetry } from "../modules/mirror-link/contract";
import type { CubicVoltageSegment } from "../modules/mirror-link/snake-cubic";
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

/** Scan settings and commanded voltage curve available when the raster was frozen. */
export type FrozenDecoderScan = {
  state: ScanProfile;
  scope: ScanScopeTelemetry;
  timed: boolean;
  exposure: TriggeredTiming | null;
  /** Absolute commanded voltages at knots and at interior cubic preview points. */
  voltage_samples: Array<Pos & { t_offset_us: number }>;
  /** Differential cubic through the quantized DAC controls, before output rounding. */
  cubic_voltage_segments?: CubicVoltageSegment[];
  provenance: {
    scope: "applied-at-freeze" | "simulated-at-freeze";
    exact_frame_match: false;
    captured_at_ns?: string;
    revision?: number;
    run_id?: number;
    trajectory_id?: number | null;
    state_at_capture?: string;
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
