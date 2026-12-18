// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Per-frame recorder metadata schema: the .fovea telemetry channel carries one JSON doc
// per frame with extras ({stream, seq, t, ...extras}, correlated by (stream, seq)). This
// module pins the DECODER-FACING shape of those extras (pyfovea/viewer read them) + the
// frame↔voltage binding builder. RecordingSink.write(extra) stays generic (unknown keys
// pass through) — this schema documents the BLESSED keys, it does not gate them.
// spec: docs/spec/orchestration/capture-recording.md#recorder-metadata

/** MEMS mirror voltage {x, y} in volts. */
export type Volt = { x: number; y: number };

/** Provenance of a recorded frame's `volt` in legacy recordings:
 *  - `"fin-averaged"` — the exposure-averaged voltage from the capture reply;
 *  - `"history-interpolated"` — the commanded voltage at the frame's capture
 *    time, interpolated from the host's actuation history;
 *  - `"live-snapshot"` — a controller reading taken at frame arrival.
 *  Format-4 recordings carry exposure records instead. */
export type VoltSource = "fin-averaged" | "history-interpolated" | "live-snapshot";

/** Blessed keys of a recorded frame's per-frame telemetry extras (the payload
 *  of the `.fovea` `telemetry` channel doc, beyond `{stream, seq, t}`). All
 *  optional and additive — this is the documented schema decoders rely on, not
 *  an exhaustive type of what `write()` accepts. */
export interface RecordedFrameExtras {
  /** Firmware-monotonic capture id from the FIN: stable frame identity
   *  binding this recorded frame to the CMD_FRAME that produced it. Correlated
   *  to the camera frame host-side via the FIN `t_exposure`/timestamp pairing. */
  frame_id?: number;
  /** This stream's mirror voltage. When `volt.source === "fin-averaged"` it is
   *  the exposure-averaged value; otherwise a live at-arrival snapshot. */
  volt?: Volt;
  "volt.unit"?: "volt";
  /** Where `volt` came from — see {@link VoltSource}. */
  "volt.source"?: VoltSource;
  /** Mirror angle {x, y}. */
  angle?: { x: number; y: number };
  "angle.unit"?: "radian";
  /** 3×3 homography (row-major, 9 numbers) for this stream. */
  affine?: number[];
}
