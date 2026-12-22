// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The match-vergence loop every vergence app shares: the strip and needle
// geometry under the magnification order, the gains on the three DOF
// controllers, and the L/R match join that steps once per fresh pair.
// The apps own the pipes and the control law's holds.
// spec: docs/spec/application/disparity-scope.md#match-join

import type { Point2d, Rect, Size } from "core/Geometry";
import { RECT, VEC } from "@lib/util/geometry";
import type { Eye } from "@lib/eyes";
import { matchPartnerStale } from "./match-join";
import type { PID, PID2D } from "@lib/pid";
import { foveaTileSize, matchMagnification } from "./vergence";
import { VSHIFT_LIMIT_DEG } from "./tuning";

type Gains = [number, number, number];

/** One side's template-match result: haystack-local rect in scaled strip px,
 *  the strip frame's crop origin in wide px. */
export type MatchValues = {
  rect: Rect;
  score: number;
  origin: Point2d;
  seq?: number;
  deviceTimestamp?: number;
};

export type MatchTuning = {
  pan: Gains;
  depth: Gains;
  v_shift: Gains;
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

type SideMatch = { center: Point2d; score: number; seq: number; at: number; epoch: number };

/** What one arriving match means for the loop. */
export type JoinResult =
  | { kind: "wait" }
  | { kind: "skew" | "stale" }
  | { kind: "pair"; l: Point2d; r: Point2d; scores: { l: number; r: number } };

const positive = (v: number | null | undefined): v is number => v != null && Number.isFinite(v) && v > 0;

export function createMatchVergence(opts: {
  controllers: { pan: PID2D; verge: PID; v_shift: PID };
  shiftLimitRad: number;
  geometry(): MatchGeometry;
  tuning(): MatchTuning;
  now(): number;
  /** Partner age bound, ms; the join's default when absent. */
  staleMs?(): number | undefined;
  /** True when two capture epochs cannot be one trigger slot. */
  skewed?(epochL: number, epochR: number): boolean;
}) {
  const latest: Partial<Record<Eye, SideMatch>> = {};
  let lastSteppedSeq = -1;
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

  /** The wide frame's view of one fovea, `wide / zoom`, around `center`; expanded for the strip. */
  function tileRect(center: Point2d, expand = { x: 1, y: 1 }): Rect {
    const z = Math.max(1, matchZoom());
    const { wide } = opts.geometry();
    return clampToWide(RECT.fromCenter(center, { width: wide.width / z * expand.x, height: wide.height / z * expand.y }));
  }

  /** A side's match lifted to wide px: its full-res rect (strip-local) and center. */
  function lift(v: MatchValues): { rect: Rect; center: Point2d } {
    const rect = VEC.mul(v.rect, 1 / (stripScale > 0 ? stripScale : 1));
    const c = RECT.getCenter(rect);
    return { rect, center: { x: v.origin.x + c.x, y: v.origin.y + c.y } };
  }

  return {
    matchZoom,
    tileRect,
    lift,
    measuredZoom,
    clampToWide,
    /** Strip px per wide px. */
    get stripScale() {
      return stripScale;
    },

    syncGains(t: MatchTuning): void {
      const { pan, verge, v_shift } = opts.controllers;
      const p = { kp: t.pan[0], ki: t.pan[1], kd: t.pan[2], limits: [-opts.shiftLimitRad, opts.shiftLimitRad] as [number, number] };
      pan.setParams({ x: p, y: p });
      verge.setParams({ kp: t.depth[0], ki: t.depth[1], kd: t.depth[2] });
      const vLimit = VSHIFT_LIMIT_DEG * Math.PI / 180;
      v_shift.setParams({ kp: t.v_shift[0], ki: t.v_shift[1], kd: t.v_shift[2], limits: [-vLimit, vLimit] });
    },

    /** The match strip: the center tile expanded by `expand_x`/`expand_y`. */
    stripRect(center: Point2d): Rect {
      const t = opts.tuning();
      return tileRect(center, { x: t.expand_x, y: t.expand_y });
    },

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

    /** Joins an arriving match with its partner: a pair steps once per pair
     *  seq (the older side's), never on a stale or skewed partner. */
    join(side: Eye, v: MatchValues): JoinResult {
      const m: SideMatch = {
        center: lift(v).center, score: v.score, seq: v.seq ?? 0, at: opts.now(), epoch: v.deviceTimestamp ?? 0,
      };
      latest[side] = m;
      const other = latest[side === "L" ? "R" : "L"];
      if (!other || m.seq < other.seq) return { kind: "wait" };
      if (opts.skewed?.(m.epoch, other.epoch)) return { kind: "skew" };
      if (matchPartnerStale({ ageMs: m.at - other.at, seqGap: m.seq - other.seq }, opts.staleMs?.())) return { kind: "stale" };
      const pairSeq = Math.min(m.seq, other.seq);
      if (pairSeq <= lastSteppedSeq) return { kind: "wait" };
      lastSteppedSeq = pairSeq;
      const [l, r] = side === "L" ? [m, other] : [other, m];
      return { kind: "pair", l: l.center, r: r.center, scores: { l: l.score, r: r.score } };
    },

    reset(): void {
      delete latest.L;
      delete latest.R;
      lastSteppedSeq = -1;
    },
  };
}

export type MatchVergence = ReturnType<typeof createMatchVergence>;
