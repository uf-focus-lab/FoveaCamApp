// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { lumaOf, middleRows, rgbaOf, type Raster } from "./raster";
import { matchStereo } from "./stereo-match";
import { matchWide, type WideMatchInput, type WideRaster } from "./wide-vergence-match";

/** Two eyes of one exposure, or each eye against the wide picture. */
export type MatchRequest =
  | { left: Raster; right: Raster; rows?: number; strip: boolean; ring: boolean; minScore?: number }
  | { crop: WideMatchInput["crop"]; wide: Raster; eyes: Partial<Record<"L" | "R", Raster>>; minScore?: number };

export function matchRasters(request: MatchRequest) {
  if ("crop" in request) {
    const wide = rgbaOf(request.wide);
    if (!wide) return { matches: {} };
    const { crop, minScore } = request;
    const eyes: WideMatchInput["eyes"] = {};
    for (const eye of ["L", "R"] as const) {
      const picture = request.eyes[eye] && rgbaOf(request.eyes[eye]);
      if (picture) eyes[eye] = raster(picture.data, picture, 4);
    }
    return { matches: matchWide({ crop, minScore, eyes, wide: raster(lumaOf(wide), wide, 1) }) };
  }
  const { rows, strip, ring, minScore } = request;
  const [left, right] = [request.left, request.right].map((eye) => rgbaOf(rows ? middleRows(eye, rows) : eye));
  if (!left || !right || left.width !== right.width || left.height !== right.height) return { match: null };
  return { match: matchStereo({ width: left.width, height: left.height, left: left.data, right: right.data,
    minScore, strip, ring, correlationOnly: true }) };
}

const raster = (data: ArrayBuffer, { width, height }: { width: number; height: number }, channels: number): WideRaster =>
  ({ data, shape: [height, width], channels });
