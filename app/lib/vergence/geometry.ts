// Pure fovea-into-wide match geometry shared by Disparity Scope and MirrorLink.
// spec: docs/spec/application/disparity-scope.md (§magnification, §needle-geometry)

import type { Point2d, Rect, Size } from "core/Geometry";

export type ZoomTier = "knob" | "override" | "measured" | "none";
export type ResolvedZoom = { zoom: number; tier: ZoomTier };

const usable = (v: number | null | undefined): v is number =>
  v != null && Number.isFinite(v) && v > 0;

/** Mean of both eyes' measured magnification, one eye's when only one is known. */
export function measuredZoom({ L, R }: { L: number | null; R: number | null }): number | null {
  if (L !== null && R !== null) return (L + R) / 2;
  return L ?? R;
}

/** Resolution order: knob > per-triple override > measured > 1. A knob of 0 means Auto. */
export function resolveZoom(opts: {
  knob?: number;
  override?: number | null;
  measured?: number | null;
}): ResolvedZoom {
  if (usable(opts.knob)) return { zoom: opts.knob, tier: "knob" };
  if (usable(opts.override)) return { zoom: opts.override, tier: "override" };
  if (usable(opts.measured)) return { zoom: opts.measured, tier: "measured" };
  return { zoom: 1, tier: "none" };
}

export function clampToFrame(r: Rect, frame: Size): Rect {
  const x = Math.max(0, Math.min(r.x, frame.width));
  const y = Math.max(0, Math.min(r.y, frame.height));
  return {
    x,
    y,
    width: Math.max(1, Math.min(r.width, frame.width - x)),
    height: Math.max(1, Math.min(r.height, frame.height - y)),
  };
}

function centered(center: Point2d, size: Size, frame: Size): Rect {
  return clampToFrame(
    { x: center.x - size.width / 2, y: center.y - size.height / 2, ...size },
    frame,
  );
}

export type MatchGeometry = {
  /** The wide crop one fovea frame covers, centred on the target. */
  tile: Rect;
  /** The tile expanded by `expand`: where the needle is searched. */
  strip: Rect;
  /** Strip pixels per wide pixel. */
  stripScale: number;
  /** Needle size at `stripScale`; measured zoom pairs with fovea dimensions, every other tier with wide dimensions. */
  needle: Size;
};

export function matchGeometry(opts: {
  wide: Size;
  fovea: Size;
  zoom: ResolvedZoom;
  /** 0 matches at wide resolution, 1 at full fovea resolution. */
  scale: number;
  expand: { x: number; y: number };
  target: Point2d;
}): MatchGeometry {
  const { wide, fovea, zoom, expand, target } = opts;
  const z = Math.max(1, zoom.zoom);
  const stripScale = 1 + (zoom.zoom - 1) * Math.max(0, Math.min(1, opts.scale));
  const base = zoom.tier === "measured" ? fovea : wide;
  const tileSize = { width: wide.width / z, height: wide.height / z };
  return {
    tile: centered(target, tileSize, wide),
    strip: centered(target, { width: tileSize.width * expand.x, height: tileSize.height * expand.y }, wide),
    stripScale,
    needle: {
      width: Math.max(1, Math.round((base.width * stripScale) / zoom.zoom)),
      height: Math.max(1, Math.round((base.height * stripScale) / zoom.zoom)),
    },
  };
}
