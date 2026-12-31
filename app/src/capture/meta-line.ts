// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// A held picture's data in one line: its size, its channels and its exposure.

const EYES = ["left", "center", "right"];
/** The three cameras as they stand on the rig, then the rest, newest first. */
export function inOrder<T>(entries: readonly T[], nameOf: (entry: T) => string): T[] {
  const place = (entry: T) => { const at = EYES.indexOf(nameOf(entry)); return at < 0 ? EYES.length : at; };
  return entries.toReversed().sort((a, b) => place(a) - place(b));
}

type Picture = { shape: readonly number[]; channels: number };
export function metaLine(meta: unknown, picture: Picture | null): string {
  const known = (meta && typeof meta === "object" ? meta : {}) as { shape?: unknown; channels?: unknown; exposure?: unknown; png_bit_depth?: unknown; capture?: unknown };
  const [rows, cols] = Array.isArray(known.shape) ? known.shape : picture?.shape ?? [], channels = known.channels ?? picture?.channels;
  return [
    rows && cols && `${cols}×${rows}`,
    channels && `${channels} ch`,
    known.png_bit_depth && `${known.png_bit_depth} bit`,
    typeof known.capture === "string" && known.capture,
    typeof known.exposure === "number" && `${(known.exposure / 1000).toFixed(2)} ms`,
  ].filter(Boolean).join(" · ") || "—";
}
