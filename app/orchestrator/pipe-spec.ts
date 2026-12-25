// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Pipe specs by geometry and format: pictures, raw sensor data and its zlib
// streams. spec: docs/spec/orchestration/pipes.md

import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";
import { pixelFormatSpec } from "../../docs/schema/pixel-formats.js";

export interface FrameSpecOptions {
  pixelFormat?: string;
  dtype?: PipeSpec["dtype"];
  channels?: number;
  bytesPerElement?: number;
  /** Ring footprint of a variable-size pipe; frames carry their active dims. */
  max?: { width: number; height: number };
  ringDepth?: number;
}

/** A frame pipe spec; RGBA8 by default. */
export function frameSpec(
  id: string,
  width: number,
  height: number,
  {
    pixelFormat = "RGBA8",
    dtype = "U8",
    channels = 4,
    bytesPerElement = 1,
    max,
    ringDepth = 4,
  }: FrameSpecOptions = {},
): PipeSpec {
  const w = Math.round(width);
  const h = Math.round(height);
  const pixel = channels * bytesPerElement;
  return {
    id,
    pixelFormat,
    dtype,
    width: w,
    height: h,
    channels,
    stride: w * pixel,
    bytesPerFrame: w * h * pixel,
    ringDepth,
    ...(max
      ? { maxWidth: max.width, maxHeight: max.height, maxBytes: max.width * max.height * pixel }
      : {}),
  };
}

/** A raw pipe's spec with the significant bits of its samples, which a codec
 *  suffix on the pixel format hides from readers of the format alone. */
export type RawPipeSpec = PipeSpec & { significantBits: number };

/** The camera fields a raw pipe's geometry follows from. */
export interface RawGeometrySource {
  serial: string;
  /** Canonical pixel-format name (`docs/schema/pixel-formats`). */
  pixel_format: string;
  getFeatureInt(name: string): number;
}

/** Ring slot count of a raw pipe. Its ring serves latest-wins readers: a
 *  recording and the compressor take their frames in process. */
export const DEFAULT_RAW_RING_DEPTH = 4;

/** Slots for a capture burst, which reads the ring in order. */
export const CAPTURE_RING_DEPTH = 8;

/** The UNPACKED `camera/<serial>/raw` spec: the sensor's decoded container
 *  (12p→16-bit unpack already happened at Frame construction), so a whole-byte
 *  format stays 1 byte/elem and a 12p/16 format is a U16 container. */
export function rawPipeSpec(
  camera: RawGeometrySource,
  pipeId = `camera/${camera.serial}/raw`,
  ringDepth = DEFAULT_RAW_RING_DEPTH,
): RawPipeSpec {
  const format = camera.pixel_format;
  const spec = pixelFormatSpec(format);
  const channels = spec?.channels ?? 1;
  // Frame construction unpacks 12p → a 16-bit container, so the raw (unpacked)
  // pipe is U16 for any 12p/16 format and U8 for whole-byte 8-bit formats.
  const dtype = spec?.dtype === "U16" ? "U16" : "U8";
  const bytesPerElement = dtype === "U16" ? 2 : 1;
  const width = camera.getFeatureInt("Width");
  const height = camera.getFeatureInt("Height");
  const stride = width * channels * bytesPerElement;
  const bytesPerFrame = stride * height;
  return {
    id: pipeId,
    pixelFormat: format,
    dtype,
    width,
    height,
    channels,
    stride,
    bytesPerFrame,
    significantBits: spec?.significantBits ?? (dtype === "U16" ? 16 : 8),
    ringDepth,
  };
}

/** The PACKED `camera/<serial>/raw12p` spec: the original wire payload.
 *  Advertise TRUE image `width`/`height` +
 *  `channels`=1 + `dtype`="U8" (opaque byte stream), `stride`=packed bytes/row,
 *  `significantBits` from the format (12 for 12p) so the viewer can unpack, and
 *  `maxBytes`/`bytesPerFrame` = the packed footprint. A whole-byte format packs
 *  to its own byte count (rig fake camera runs Mono8). */
export function raw12pPipeSpec(
  camera: RawGeometrySource,
  pipeId = `camera/${camera.serial}/raw12p`,
  ringDepth = DEFAULT_RAW_RING_DEPTH,
): RawPipeSpec {
  const format = camera.pixel_format;
  const spec = pixelFormatSpec(format);
  const width = camera.getFeatureInt("Width");
  const height = camera.getFeatureInt("Height");
  const significantBits = spec?.significantBits ?? 8;
  // Packed row bytes: 12p wire = 2 samples in 3 bytes (12 bits/sample); a whole-
  // byte format keeps its container bytes. `channels` is 1 in packed space
  // (Bayer/mono mosaics are single-channel; RGB packing is out of scope here).
  const channels = spec?.channels ?? 1;
  const stride = spec?.isPacked
    ? Math.ceil((width * channels * 12) / 8)
    : width * channels * (spec?.dtype === "U16" ? 2 : 1);
  const bytesPerFrame = stride * height;
  return {
    id: pipeId,
    // The packed wire format label (e.g. "BayerRG12p") — the viewer splits any
    // codec suffix off and unpacks by this base format.
    pixelFormat: format,
    dtype: "U8",
    width,
    height,
    channels,
    stride,
    bytesPerFrame,
    significantBits,
    // Active geometry the tap publishes is stride×height (a flat byte stream),
    // so the ring slot is bounded by the packed footprint.
    maxWidth: stride,
    maxHeight: height,
    maxBytes: bytesPerFrame,
    ringDepth,
  };
}

/** zlib worst-case output bound for an `n`-byte input (`compressBound`):
 *  n + ceil(n/16k)*5-ish + header — the canonical n + (n>>12) + (n>>14) +
 *  (n>>25) + 13 formula, matching what the native brick sizes its slots to. */
export const zlibBound = (n: number): number =>
  n + (n >> 12) + (n >> 14) + (n >> 25) + 13;

/** Codec suffix appended to the source `pixelFormat`. */
export const ZLIB_SUFFIX = "/zlib";

/** Build the sibling output advert for a compressed stream: source format +
 *  `/zlib`, same decoded dtype, geometry and significant bits, worst-case slot. The payload is an
 *  opaque VARIABLE-LENGTH byte blob (ring v5 `payloadBytes` carries the exact
 *  compressed length; `bytesPerFrame` stays the source's nominal size). */
export function compressPipeSpec(
  source: RawPipeSpec,
  pipeId = `${source.id}${ZLIB_SUFFIX}`,
): RawPipeSpec {
  const srcMax = Math.max(source.maxBytes ?? 0, source.bytesPerFrame);
  const bound = zlibBound(srcMax);
  return {
    ...source,
    id: pipeId,
    pixelFormat: `${source.pixelFormat}${ZLIB_SUFFIX}`,
    // The brick forwards the SOURCE frame's identity (width/height/origin) per
    // blob, so the output ring must admit the source's max ACTIVE dims
    // (`offer()` guards width>maxWidth / height>maxHeight — core test 32); only
    // the SLOT byte size grows to the zlib worst case. The actual per-frame
    // blob length rides the ring-v5 slot header, never dim-derived.
    maxWidth: source.maxWidth ?? source.stride,
    maxHeight: source.maxHeight ?? source.height,
    maxBytes: bound,
  };
}
