// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The strip and needle geometry of the match every vergence app runs, under the
// magnification order. spec: docs/spec/application/disparity-scope.md#needle-geometry

import type { Point2d, Rect, Size } from "core/Geometry";
import { RECT, VEC } from "@lib/util/geometry";
import type { Eye } from "@lib/eyes";
import { foveaTileSize, matchMagnification } from "./vergence";

/** One side's template-match result: haystack-local rect in scaled strip px,
 *  the strip frame's crop origin in wide px. */
export type MatchValues = {
  rect: Rect;
  score: number;
  sharp: boolean;
  rivals: (Point2d & { score: number })[];
  origin: Point2d;
};

/** Where a fovea's picture was found in the wide frame, and how far from there (wide px)
 *  the other places are that fit about as well. */
export type MatchInfo = { rect: Rect; score: number; sharp: boolean; rivals: { x: number; y: number; score: number }[] };

export type MatchTuning = {
  /** 0 matches at wide resolution, 1 at fovea resolution. */
  scale: number;
  expand_x: number;
  expand_y: number;
};

export type MatchGeometry = {
  wide: Size;
  fovea: Size;
  /** Calibration-measured fovea/wide magnification per eye. */
  magnification: Record<Eye, number | null> | null;
  /** The triple's stored zoom override. */
  zoomOverride: number | null;
  /** The app's zoom knob; 0 = Auto. */
  knob: number;
};

const positive = (v: number | null | undefined): v is number => v != null && Number.isFinite(v) && v > 0;

/** The strip and needles under the current tuning, and a match in wide pixels. */
export function createMatchGeometry(opts: { geometry(): MatchGeometry; tuning(): MatchTuning }) {
  let stripScale = 1;

  function measuredZoom(): number | null {
    const m = opts.geometry().magnification;
    if (!m) return null;
    if (m.L !== null && m.R !== null) return (m.L + m.R) / 2;
    return m.L ?? m.R;
  }

  function matchZoom(): number {
    const g = opts.geometry();
    return matchMagnification(measuredZoom(), g.knob, g.zoomOverride);
  }

  /** The needle scaler's zoom and base dims, paired by the zoom's units:
   *  measured → fovea dims, nominal → wide dims. */
  function needleGeometry(): { zoom: number; base: Size } {
    const g = opts.geometry();
    const measured = measuredZoom();
    const measuredWins = !positive(g.knob) && !positive(g.zoomOverride) && positive(measured);
    return { zoom: matchMagnification(measured, g.knob, g.zoomOverride), base: measuredWins ? g.fovea : g.wide };
  }

  function clampToWide(r: Rect): Rect {
    const { wide } = opts.geometry();
    const x = Math.max(0, Math.min(r.x, wide.width));
    const y = Math.max(0, Math.min(r.y, wide.height));
    return {
      x, y,
      width: Math.max(1, Math.min(r.width, wide.width - x)),
      height: Math.max(1, Math.min(r.height, wide.height - y)),
    };
  }

  /** The wide frame's view of one fovea, `wide / zoom`. */
  function tileSize(): Size {
    const z = Math.max(1, matchZoom()), { wide } = opts.geometry();
    return { width: wide.width / z, height: wide.height / z };
  }
  /** The tile expanded by `expand_x`/`expand_y`. */
  function stripSize(): Size {
    const { width, height } = tileSize(), t = opts.tuning();
    return { width: width * t.expand_x, height: height * t.expand_y };
  }

  /** A side's match lifted to wide px: its full-res rect (strip-local) and center. */
  function lift(v: MatchValues): { rect: Rect; center: Point2d } {
    const rect = VEC.mul(v.rect, 1 / (stripScale > 0 ? stripScale : 1));
    const c = RECT.getCenter(rect);
    return { rect, center: { x: v.origin.x + c.x, y: v.origin.y + c.y } };
  }

  /** The match as the telemetry tells it, `rect` strip-local. */
  function told(v: MatchValues): MatchInfo {
    const { rect } = lift(v), scale = rect.width / v.rect.width;
    const rivals = v.rivals.map(({ x, y, score }) => ({ x: (x - v.rect.x) * scale, y: (y - v.rect.y) * scale, score }));
    return { rect, score: v.score, sharp: v.sharp, rivals };
  }

  return {
    told,
    matchZoom,
    tileSize,
    stripSize,
    tileRect: (center: Point2d): Rect => clampToWide(RECT.fromCenter(center, tileSize())),
    lift,
    measuredZoom,
    clampToWide,
    /** Strip px per wide px. */
    get stripScale() {
      return stripScale;
    },

    stripRect: (center: Point2d): Rect => clampToWide(RECT.fromCenter(center, stripSize())),

    /** Resolves the strip scale and the needle size that lands at the same
     *  px per wide px (CCOEFF matching is not scale-invariant). */
    scales(): { ratio: number; dsize: Size } {
      const ratio = Math.max(0, Math.min(1, opts.tuning().scale));
      stripScale = 1 + (matchZoom() - 1) * ratio;
      const g = needleGeometry();
      const size = foveaTileSize({ width: g.base.width, height: g.base.height, zoom: g.zoom, scale: stripScale });
      return {
        ratio: stripScale,
        dsize: { width: Math.max(1, Math.round(size.width)), height: Math.max(1, Math.round(size.height)) },
      };
    },
  };
}
