// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Rect, Size } from "core/Geometry";
import type { Mat } from "core/Vision";
import { ROLLING_LIMITS } from "./planner/defaults";
import { clipToField, inField, reach, type RollingField } from "./planner/field";
import type { TargetDefinition } from "./planner/targets";
type Eyes = TargetDefinition["eyes"];
const clip = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
/** Targets lie in the angles of the wide camera: without its picture and its intrinsic there are none. */
export const NO_FIELD = "Needs the Center Wide picture and its Intrinsic";

export const centerOf = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

export function targetConnector(tile: Rect, box: Rect, view: Rect): Point2d[] {
  const verticalList = tile.x >= view.x + view.width;
  const from = centerOf(tile), to = centerOf(box);
  const start = verticalList ? tile.x : tile.y;
  const end = verticalList ? Math.min(box.x + box.width, view.x + view.width)
    : Math.min(box.y + box.height, view.y + view.height);
  const a = verticalList ? from.y : from.x;
  const b = verticalList ? to.y : to.x;
  const stub = Math.min(10, (start - end) / 3);
  const diagonal = Math.min(Math.abs(b - a), start - end - 2 * stub);
  const turn = a + Math.sign(b - a) * diagonal;
  const point = (u: number, v: number) => verticalList ? { x: u, y: v } : { x: v, y: u };
  return [point(start, a), point(start - stub, a), point(start - stub - diagonal, turn),
    point(end + stub, b), point(end, b)];
}

export function widePoint(angle: Point2d, { center, focal }: RollingField) {
  return { x: center.x + Math.tan(angle.x) * focal.x, y: center.y + Math.tan(angle.y) * focal.y };
}

export function trackAim(point: Point2d, offset: Point2d, { center, focal }: RollingField) {
  return {
    x: Math.atan((point.x - center.x) / focal.x) + offset.x,
    y: Math.atan((point.y - center.y) / focal.y) + offset.y,
  };
}

export function monoEye(target: TargetDefinition, roster: TargetDefinition[], field?: RollingField | null, point?: Point2d) {
  const { location } = target;
  const aim = point ?? (location.kind === "fixed" ? location.angle
    : field && trackAim(centerOf(location.roi), location.aimOffset, field));
  if (field && aim) {
    const left = inField(field, "L", aim), right = inField(field, "R", aim);
    if (left !== right) return left ? "L" : "R";
  }
  if (target.autoEye && target.eyes !== "stereo") return target.eyes;
  let balance = 0;
  for (const t of roster) {
    if (t.id === target.id || !t.enabled || t.eyes === "stereo") continue;
    balance += t.eyes === "L" ? 1 : -1;
  }
  if (balance) return balance > 0 ? "R" : "L";
  return aim && aim.x > 0 ? "R" : "L";
}

export function fixedAim(point: Point2d, offset: Point2d, field: RollingField, eyes: Eyes | "either" = "stereo") {
  return clipToField(field, eyes, trackAim(point, offset, field));
}

export function aimRange(field: RollingField, eyes: Eyes | "either", angle: Point2d, axis: "x" | "y") {
  const bound = (sign: number) => {
    let lo = 0, hi = Math.max(...field.radii.L, ...field.radii.R);
    while (hi - lo > 0.00001) {
      const mid = (lo + hi) / 2;
      if (inField(field, eyes, { ...angle, [axis]: sign * mid })) lo = mid;
      else hi = mid;
    }
    return sign * Math.floor(lo * 10000) / 10;
  };
  return { min: bound(-1), max: bound(1) };
}

export function fieldOutline(field: RollingField, eyes: Eyes | "either") {
  return field.radii.L.map((_, i) => {
    const theta = 2 * Math.PI * i / field.radii.L.length;
    const r = reach(field, eyes, theta);
    const p = widePoint({ x: r * Math.cos(theta), y: r * Math.sin(theta) }, field);
    return p.x + "," + p.y;
  }).join(" ");
}

export function foveaBox(aim: Point2d, field: RollingField, eyes: Eyes): Rect {
  const { L, R } = field.footprint;
  const { width, height } = eyes === "stereo"
    ? { width: Math.min(L.width, R.width), height: Math.min(L.height, R.height) }
    : field.footprint[eyes];
  return { x: aim.x - width / 2, y: aim.y - height / 2, width, height };
}

export function centeredBox(center: Point2d, size: Size, frame: Size): Rect {
  const width = Math.min(frame.width, Math.round(size.width));
  const height = Math.min(frame.height, Math.round(size.height));
  return {
    x: clip(Math.round(center.x - width / 2), 0, frame.width - width),
    y: clip(Math.round(center.y - height / 2), 0, frame.height - height),
    width, height,
  };
}

export function seedBox(start: Point2d, point: Point2d, previous: Size, frame: Size): Rect {
  const width = Math.abs(point.x - start.x);
  const height = Math.abs(point.y - start.y);
  const { minRoi, maxRoi } = ROLLING_LIMITS;
  if (Math.max(width, height) < minRoi / 2) return centeredBox(start, previous, frame);
  return centeredBox(
    { x: (start.x + point.x) / 2, y: (start.y + point.y) / 2 },
    { width: clip(width, minRoi, maxRoi), height: clip(height, minRoi, maxRoi) }, frame,
  );
}

/** The 4:3 part of the wide view a target's thumbnail shows; null when the view is too small for one. */
export function thumbCrop(box: Rect, frame: Size): Rect | null {
  const scale = Math.min(Math.ceil(Math.max(box.width / 4, box.height / 3, 12)),
    Math.floor(frame.width / 4), Math.floor(frame.height / 3));
  return scale ? centeredBox(centerOf(box), { width: scale * 4, height: scale * 3 }, frame) : null;
}

const colors = ["#54dcca", "#ffbf59", "#b8a2ff", "#ff89ac", "#77bdff", "#aedf65", "#ff8960", "#83efff"];
export type TargetBadge = { id: string; number: number; color: string };

export function targetBadges(ids: string[], previous: TargetBadge[] = []): TargetBadge[] {
  const retained = previous.filter(b => ids.includes(b.id));
  const available = colors.map((_, i) => i + 1).filter(n => !retained.some(b => b.number === n));
  return ids.map(id => {
    const badge = retained.find(b => b.id === id);
    if (badge) return badge;
    const number = available.shift()!;
    return { id, number, color: colors[number - 1] };
  });
}

export function badgePositions(boxes: (Rect | null)[], selected: number, unit: number) {
  const size = 17 * unit;
  const occupied = boxes.filter((b): b is Rect => !!b);
  const positions = new Map<number, Point2d>();
  function place(index: number) {
    const b = boxes[index];
    if (!b) return;
    const x = b.x + Math.min(0, (b.width - size) / 2);
    const y = b.y + Math.min(0, (b.height - size) / 2);
    const candidates = [
      { x, y: b.y - size }, { x, y: b.y + b.height },
      { x: b.x - size, y }, { x: b.x + b.width, y },
    ];
    const free = candidates.find(p => occupied.every(r => p.x + size <= r.x || p.x >= r.x + r.width ||
      p.y + size <= r.y || p.y >= r.y + r.height));
    const p = free ?? (index === selected ? candidates[0] : null);
    if (!p) return;
    occupied.push({ ...p, width: size, height: size });
    positions.set(index, { x: p.x - b.x, y: p.y - b.y });
  }
  place(selected);
  boxes.forEach((_, i) => { if (i !== selected) place(i); });
  return positions;
}

export function calloutPosition(box: Rect, frame: Size, area: Size, panel: Size, neighbors: Rect[]) {
  const scale = Math.min(area.width / frame.width, area.height / frame.height);
  const project = (b: Rect) => ({
    x: area.width / 2 + (b.x - frame.width / 2) * scale - 17,
    y: area.height / 2 + (b.y - frame.height / 2) * scale - 17,
    width: b.width * scale + 34, height: b.height * scale + 34,
  });
  const bounds = project(box);
  const { x, y } = centerOf(bounds);
  const { width: w, height: h } = panel;
  const candidates = [
    { left: x - w / 2, top: bounds.y - h - 10 },
    { left: x - w / 2, top: bounds.y + bounds.height + 10 },
    { left: bounds.x + bounds.width + 10, top: y - h / 2 },
    { left: bounds.x - w - 10, top: y - h / 2 },
  ];
  const others = neighbors.map(project);
  let best = candidates[0], score = Infinity;
  for (const candidate of candidates) {
    const left = clip(candidate.left, 4, area.width - w - 4);
    const top = clip(candidate.top, 4, area.height - h - 4);
    const overlap = (r: Rect) =>
      Math.max(0, Math.min(left + w, r.x + r.width) - Math.max(left, r.x)) *
      Math.max(0, Math.min(top + h, r.y + r.height) - Math.max(top, r.y));
    const cost = 20 * overlap(bounds) + others.reduce((total, r) => total + overlap(r), 0);
    if (cost < score) {
      score = cost;
      best = { left, top };
      if (!cost) break;
    }
  }
  return best;
}

/** A predicted path error in mdeg, coarse: a prediction, not a measurement. */
export function mdeg(rad: number): string {
  const m = rad * 180e3 / Math.PI;
  return !(m >= 0) ? "—" : m < 0.1 ? "<0.1" : m < 10 ? m.toFixed(1) : m <= 999 ? m.toFixed(0) : ">999";
}
