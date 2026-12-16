// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import type { CheckerProfile } from "@lib/checker-decoder";
import type { PsfTile } from "@lib/decoder-psf";

type PlotPoint = [number, number];
type LocateSample = (index: number, intensity: number) => PlotPoint;

export function checkerPsfTrace(values: ArrayLike<number>, locate: LocateSample) {
  let trace = "";
  const isolated: PlotPoint[] = [];
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) continue;
    const point = locate(i, values[i]);
    const connectsBefore = Number.isFinite(values[i - 1]);
    if (connectsBefore || Number.isFinite(values[i + 1])) {
      trace += `${connectsBefore ? "L" : "M"}${point.join(",")}`;
    } else {
      isolated.push(point);
    }
  }
  return { trace, isolated };
}

export function checkerPsfBand(lower: Float32Array, upper: Float32Array, locate: LocateSample) {
  let band = "", whiskers = "";
  let low: string[] = [], high: string[] = [];
  function finish() {
    if (low.length > 1) band += `M${high.join("L")}L${low.reverse().join("L")}Z`;
    if (low.length === 1 && low[0] !== high[0]) whiskers += `M${low[0]}L${high[0]}`;
    low = [];
    high = [];
  }
  for (let i = 0; i < lower.length; i++) {
    if (!Number.isFinite(lower[i]) || !Number.isFinite(upper[i])) {
      finish();
      continue;
    }
    low.push(locate(i, lower[i]).join(","));
    high.push(locate(i, upper[i]).join(","));
  }
  finish();
  return { band, whiskers };
}

export function checkerPsfViewport(square: { x: number; y: number; size: number }, tile?: Pick<PsfTile, "x" | "y">) {
  const halfX = (tile?.x.radius ?? 4) + 0.5;
  const halfY = (tile?.y.radius ?? 4) + 0.5;
  const halfSpan = Math.max(halfX, halfY);
  const scale = square.size / (2 * halfSpan);
  const origin = { x: square.x + square.size / 2, y: square.y + square.size / 2 };
  const atX = (offset: number) => origin.x + offset * scale;
  const atY = (offset: number) => origin.y + offset * scale;
  return {
    halfSpan, atX, atY,
    raster: { x: atX(-halfX), y: atY(-halfY), width: 2 * halfX * scale, height: 2 * halfY * scale },
  };
}

export function checkerProfileRange(firstPixel: number, pixelCount: number, center: number, samples: CheckerProfile) {
  // The decoder treats integer frame coordinates as pixel centers. The image
  // starts half a pixel earlier. An interpolated sample can fall beyond it.
  const cropStart = firstPixel - center - 0.5;
  const cropEnd = cropStart + pixelCount;
  const start = Math.min(cropStart, samples[0]?.offset ?? cropStart);
  const end = Math.max(cropEnd, samples.at(-1)?.offset ?? cropEnd);
  return { start, end, cropStart, cropEnd };
}

export function checkerOffsetTicks(start: number, end: number, length: number, labelGap: number) {
  const target = Math.max(1, labelGap * (end - start) / length);
  const decade = 10 ** Math.floor(Math.log10(target));
  const majorStep = (target <= decade ? 1 : target <= 2 * decade ? 2 : target <= 5 * decade ? 5 : 10) * decade;
  const step = majorStep / 2;
  const major: number[] = [], minor: number[] = [];
  for (let i = Math.ceil(start / step); i <= Math.floor(end / step); i++) {
    (i % 2 === 0 ? major : minor).push(i === 0 ? 0 : i * step);
  }
  return { major, minor };
}
