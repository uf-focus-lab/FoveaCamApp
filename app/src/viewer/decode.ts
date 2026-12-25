// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// `x-fovea-raw` → displayable Mat, driven by channel metadata (never byte
// sniffing). core Vision imported lazily, only for U16 scaling / Bayer demosaic.
// spec: docs/spec/application/viewer.md#decode

import { inflateSync } from "node:zlib";
import type { Mat } from "core/Vision";
import { type Dtype } from "@lib/util/dtype";
import { pixelFormatSpec, cvBayerPrefix } from "../../../docs/schema/pixel-formats.js";

import { parseDecodeProps, splitCodecs, unpack12p, stripRowPadding, PACKED_BITS_PER_SAMPLE } from "@lib/fcap-raw";
export { parseDecodeProps, splitCodecs, unpack12p, type DecodeProps } from "@lib/fcap-raw";

export type FrameDecoder = (bytes: Uint8Array) => Mat<Uint8Array>;

/** Per-frame decompressors keyed by the `/codec` suffix. Only codecs the
 *  platform provides without new deps — zlib today
 *  (bz2 pluggable when core adds it). Each blob is INDEPENDENTLY compressed, so
 *  a single frame decompresses alone (the container stays seekable). */
const CODECS: Record<string, (bytes: Uint8Array) => Uint8Array> = {
  zlib: (bytes) => new Uint8Array(inflateSync(bytes)),
};

/** Undo the codec chain right-to-left (the rightmost suffix was applied last).
 *  Throws for an unknown codec — the player skips + accounts that channel. */
export function decompressChain(bytes: Uint8Array, codecs: string[]): Uint8Array {
  let out = bytes;
  for (let i = codecs.length - 1; i >= 0; i--) {
    const fn = CODECS[codecs[i]!];
    if (!fn) throw new Error(`unsupported frame codec "${codecs[i]}"`);
    out = fn(out);
  }
  return out;
}

type BayerCode = `Bayer${"GR" | "RG" | "GB" | "BG"}2RGB`;

/** OpenCV demosaic code for a pixel format, or null if it's not Bayer — driven
 *  by the shared registry (docs/schema), NOT a private regex, so viewer
 *  demosaic can't drift from the format facts. The cv constant carries the
 *  OpenCV↔PFNC off-by-one R/B-swap correction (`cvBayerPrefix`): a GenICam
 *  BayerRG mosaic demosaics with `COLOR_BayerBG2RGB`, so a raw-Bayer recording
 *  renders red-as-red. Output is honest RGB (FrameView pours R,G,B into an
 *  RGBA-native canvas). Exported for the conformance test. */
export const bayerCode = (pixelFormat: string): BayerCode | null => {
  const bayer = pixelFormatSpec(pixelFormat)?.bayer;
  return bayer ? (`${cvBayerPrefix(bayer)}2RGB` as BayerCode) : null;
};

function frameBuffer(bytes: Uint8Array, dtype: Dtype): ArrayBuffer {
  const needsAligned16 = dtype === "U16";
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    (!needsAligned16 || bytes.byteOffset % 2 === 0)
  )
    return bytes.buffer as ArrayBuffer;
  // The decoded Mat can outlive this call, so a reusable scratch buffer would
  // make later frames mutate earlier ones. Copy only when alignment/slicing
  // forces it.
  return bytes.slice().buffer;
}

/**
 * Build the synchronous per-frame decoder for one channel. Throws for dtypes
 * the preview path doesn't support (the recorder writes U8/U16 camera Mats —
 * anything else in a container is foreign data; the player skips that
 * channel and accounts it, it never kills playback).
 */
export async function createFrameDecoder(
  metadata: Record<string, string>,
): Promise<FrameDecoder> {
  const props = parseDecodeProps(metadata);
  const { dtype, shape, channels, pixelFormat, significantBits, stride } = props;
  // The transport pixelFormat may carry `/codec` suffixes over a base format
  // that may itself be PACKED (12p). Peel the codec chain per frame; unpack a
  // packed base to a 16-bit container for display.
  const { base, codecs } = splitCodecs(pixelFormat);
  // A 12p sensor format names TWO distinct transports (pipe-spec.ts): the packed
  // verbatim wire (`raw12p` tap → dtype U8, 1.5 B/px) and the UNPACKED 16-bit
  // container (`raw` tap → dtype U16, 2 B/px — `Arv::Frame` already expanded
  // the 12p at construction). Both advertise the SAME packed pixelFormat name
  // (`isPacked` true), so `isPacked` alone can't tell them apart — the advert's
  // DTYPE is the transport-packing truth: U8 ⇒ packed wire (unpack), U16 ⇒
  // already-unpacked container (reshape). Trusting `isPacked` blindly is the F3
  // striped-decode bug: it ran unpack12p over an already-16-bit raw-pipe frame.
  const formatPacked = pixelFormatSpec(base)?.isPacked ?? false;
  const packed = formatPacked && dtype === "U8";
  if (!packed && dtype !== "U8" && dtype !== "U16")
    throw new Error(`unsupported preview dtype "${dtype}"`);
  // Row geometry for stride-aware unpadding: shape is [H, W] or [H, W, C].
  const rows = shape[0] ?? 0;
  const rowWidth = shape[1] ?? 0;

  const bayer = bayerCode(base);
  const scale8 = 255 / ((1 << significantBits) - 1);
  const needsVision = packed || dtype === "U16" || bayer !== null;
  const vision = needsVision ? await import("core/Vision") : null;

  return (wire: Uint8Array): Mat<Uint8Array> => {
    // Right-to-left decode: decompress the codec chain, then interpret the base.
    const decompressed = codecs.length > 0 ? decompressChain(wire, codecs) : wire;
    let mat: Mat<Uint8Array>;
    if (packed) {
      // 12p wire → 16-bit samples (owns a fresh buffer, no aliasing), then the
      // same significantBits down-scale the live 12-bit path uses (→ /4095).
      // Strip any row padding FIRST (stride ≠ tight packed row) so a padded
      // payload unpacks row-aligned instead of shearing (F3).
      const tightRow = Math.ceil((rowWidth * channels * PACKED_BITS_PER_SAMPLE) / 8);
      const bytes = stripRowPadding(decompressed, stride, tightRow, rows);
      const samples = shape.reduce((a, b) => a * b, 1);
      const raw = Object.assign(unpack12p(bytes, samples), {
        shape: [...shape],
        channels,
      }) as Mat<Uint16Array>;
      mat = vision!.convertType(raw, "8U", scale8);
    } else if (dtype === "U16") {
      const bytes = stripRowPadding(decompressed, stride, rowWidth * channels * 2, rows);
      const buffer = frameBuffer(bytes, dtype);
      const raw = Object.assign(new Uint16Array(buffer), {
        shape: [...shape],
        channels,
      }) as Mat<Uint16Array>;
      // Same scaling the live save/preview paths use: full scale = the
      // significant bit depth, not the container width (12p → /4095).
      mat = vision!.convertType(raw, "8U", scale8);
    } else {
      const bytes = stripRowPadding(decompressed, stride, rowWidth * channels, rows);
      const buffer = frameBuffer(bytes, dtype);
      mat = Object.assign(new Uint8Array(buffer), {
        shape: [...shape],
        channels,
      }) as Mat<Uint8Array>;
    }
    // Demosaic to RGB (1ch → 3ch) — FrameView renders RGB(A) byte order.
    if (bayer) mat = vision!.cvtColor(mat, bayer);
    return mat;
  };
}
