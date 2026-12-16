// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Dtype } from "./util/dtype";
import { pixelFormatSpec } from "../../docs/schema/pixel-formats.js";

/** Split a `pixelFormat` string on `/`: the base format + its codec suffix
 *  chain (in APPLY order — leftmost applied first). Offline readers decompress
 *  right-to-left, then interpret the base format. */
export function splitCodecs(pixelFormat: string): { base: string; codecs: string[] } {
  const parts = pixelFormat.split("/");
  return { base: parts[0] ?? "", codecs: parts.slice(1) };
}

/** Unpack a GenICam 12p byte stream (2 samples in 3 bytes) into 16-bit samples
 *  (0..4095). Byte layout per pair: b0 = s0[7:0]; b1 = (s1[3:0]<<4)|s0[11:8];
 *  b2 = s1[11:4]. A trailing odd sample (rare — even sensor widths) reads 1.5
 *  bytes. */
export function unpack12p(bytes: Uint8Array, samples: number): Uint16Array {
  const out = new Uint16Array(samples);
  let bi = 0;
  let oi = 0;
  while (oi + 1 < samples) {
    const b0 = bytes[bi] ?? 0;
    const b1 = bytes[bi + 1] ?? 0;
    const b2 = bytes[bi + 2] ?? 0;
    out[oi++] = b0 | ((b1 & 0x0f) << 8);
    out[oi++] = (b1 >> 4) | (b2 << 4);
    bi += 3;
  }
  if (oi < samples) {
    const b0 = bytes[bi] ?? 0;
    const b1 = bytes[bi + 1] ?? 0;
    out[oi] = b0 | ((b1 & 0x0f) << 8);
  }
  return out;
}

/** The static decode props, parsed out of `FoveaChannel.metadata`. */
export interface DecodeProps {
  dtype: Dtype;
  shape: number[];
  channels: number;
  pixelFormat: string;
  significantBits: number;
  /** Advertised bytes-per-row on the wire (verbatim from the pipe advert). May
   *  exceed the tight row (width·channels·bytesPerElement, or the packed row for
   *  a 12p wire) when the transport carries row padding — the decoder strips it
   *  before interpreting (F3 striped-decode). `undefined`/0 ⇒ rows are tight. */
  stride?: number;
}

export function parseDecodeProps(metadata: Record<string, string>): DecodeProps {
  const dtype = metadata.dtype as Dtype;
  const shape = JSON.parse(metadata.shape ?? "[]") as number[];
  if (!dtype || !Array.isArray(shape) || shape.length < 2)
    throw new Error("channel metadata is missing x-fovea-raw decode props");
  const strideRaw = Number(metadata.stride);
  const props = {
    dtype,
    shape,
    channels: Number(metadata.channels ?? "1"),
    pixelFormat: metadata.pixelFormat ?? "Mono8",
    significantBits: Number(metadata.significantBits ?? "8"),
    stride: Number.isFinite(strideRaw) && strideRaw > 0 ? strideRaw : undefined,
  };
  warnOnSchemaDrift(props);
  return props;
}

/** GenICam 12p packs 12 bits per sample (2 samples in 3 bytes) — every packed
 *  format in the registry is a `*12p`. The tight (unpadded) packed row for
 *  `samples` pixels is `ceil(samples · 12 / 8)` bytes. */
export const PACKED_BITS_PER_SAMPLE = 12;

/** Strip row padding: if the wire `stride` exceeds the tight row byte count,
 *  copy each row's leading `tightRow` bytes into a contiguous buffer so the
 *  downstream interpretation (unpack12p / Uint8/16 reshape) sees tight rows.
 *  A no-op when `stride` is absent, equal to (or smaller than — a broken advert
 *  we don't trust) the tight row, or the payload is too short (F3). */
export function stripRowPadding(
  bytes: Uint8Array,
  stride: number | undefined,
  tightRow: number,
  rows: number,
): Uint8Array {
  if (!stride || stride <= tightRow || rows <= 0) return bytes;
  if (bytes.byteLength < stride * (rows - 1) + tightRow) return bytes;
  const out = new Uint8Array(tightRow * rows);
  for (let r = 0; r < rows; r++)
    out.set(bytes.subarray(r * stride, r * stride + tightRow), r * tightRow);
  return out;
}

function warnOnSchemaDrift(props: DecodeProps): void {
  const { base } = splitCodecs(props.pixelFormat);
  const spec = pixelFormatSpec(base);
  if (!spec) return;
  // A packed (12p) or codec-suffixed channel is an opaque byte stream on the
  // wire — the container dtype is "U8" (packed verbatim / codec blob). A packed
  // sensor format ALSO legitimately names the UNPACKED 16-bit container (the
  // `raw` tap expands 12p at Frame construction → dtype = the format's own
  // unpacked dtype, U16). Both are truthful transport dtypes for a packed base;
  // only a value that is neither is real drift.
  const transportPacked = spec.isPacked || base !== props.pixelFormat;
  const allowedDtypes = transportPacked ? ["U8", spec.dtype] : [spec.dtype];
  const mismatches = [
    ["dtype", props.dtype, allowedDtypes.join(" | "), allowedDtypes.includes(props.dtype)],
    ["channels", props.channels, spec.channels, props.channels === spec.channels],
    ["significantBits", props.significantBits, spec.significantBits, props.significantBits === spec.significantBits],
  ].filter(([, , , ok]) => !ok);
  if (mismatches.length === 0) return;
  console.warn("[viewer] recording metadata differs from pixel-format schema", {
    pixelFormat: props.pixelFormat,
    mismatches: Object.fromEntries(
      mismatches.map(([field, recorded, expected]) => [
        field,
        { recorded, expected },
      ]),
    ),
  });
}
