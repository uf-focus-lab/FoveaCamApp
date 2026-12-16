// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d, Rect } from "core/Geometry";
import { visitOffset, type VisitScan } from "../planner/scan";
import { demoTargets } from "../planner/simulation";

export const stations = {
  chart: { x: 398, y: 473, rail: 756, distance: 5000 },
  ring: { x: 734, y: 380, rail: 700, distance: 6500 },
  strip: { x: 1028, y: 561, rail: 852, distance: 3800 },
};
export type Station = keyof typeof stations;
export const stationNames = Object.keys(stations) as Station[];
export type Eye = "L" | "C" | "R";
export const zoom = { L: 9.309, R: 9.342, C: 1 };

// A stationary point moves opposite the mirror in the camera image.
export function scanDisplacement(scan: VisitScan, phase: number) {
  const offset = visitOffset(scan, phase);
  return { x: -3199 * Math.tan(offset.x), y: -3165 * Math.tan(offset.y) };
}

export function ledTrace(eye: Eye, scan?: VisitScan) {
  if (eye === "C" || !scan || !scan.scan_amp) return [{ x: 0, y: 0 }];
  const [start, end] = scan.scan_mode === "ellipse" ? [0, 1] : scan.scan_window;
  const trace: Point2d[] = [];
  const slots = 48;
  const samples = slots * 12;
  for (let i = 0; i < samples; i++) {
    const t = start + (end - start) * i / samples;
    const slot = Math.floor((t + scan.scan_phase / (2 * Math.PI)) * 50 / scan.scan_hz * slots);
    if ((slot * 13 % 31 + 31) % 31 < 12) continue;
    trace.push(scanDisplacement(scan, t));
  }
  return trace;
}

export function position(name: Station, seconds: number): Point2d {
  const { x, y } = stations[name];
  const dx = name === "chart" ? 82 * Math.sin(1.24 * seconds)
    : name === "strip" ? 94 * Math.sin(0.91 * seconds) : 0;
  return { x: x + dx, y };
}

export function stationAt(point: Point2d, seconds: number) {
  return stationNames.find(name => {
    const { x, y } = position(name, seconds);
    if (name === "strip") return Math.abs(point.x - x) < 84 && Math.abs(point.y - y) < 22;
    if (name === "ring") return Math.hypot(point.x - x, point.y - y) < 66;
    return Math.abs(point.x - x) < 82 && Math.abs(point.y - y) < 65;
  });
}

export function benchAngle(point: Point2d) {
  return { x: Math.atan((point.x - 720) / 3199), y: Math.atan((point.y - 540) / 3165) };
}

export function benchObservation({ roi }: { roi: Rect }, seconds: number) {
  const center = { x: roi.x + roi.width / 2, y: roi.y + roi.height / 2 };
  const station = stationAt(center, 0);
  if (station) center.x += position(station, seconds).x - stations[station].x;
  return benchAngle(center);
}

// The entrance pupils are 100 mm either side of Center Wide.
export function parallax(eye: Eye, depthMm: number, convergenceMm: number | null) {
  const baseline = eye === "C" ? 0 : eye === "L" ? 100 : -100;
  return baseline * 3199 * (1 / depthMm - (convergenceMm ? 1 / convergenceMm : 0));
}

export function benchTargets() {
  return demoTargets().map((target, i) => {
    const station = stations[stationNames[i]];
    target.distanceMm = station.distance;
    target.label = ["Motion chart", "BlinkCode ring", "LED strip"][i];
    if (target.location.kind === "track") {
      target.location.roi = { x: station.x - 32, y: station.y - 32, width: 64, height: 64 };
      target.location.aimOffset = { x: 0, y: 0 };
    } else target.location.angle = benchAngle(station);
    return target;
  });
}

export function seedAt(point: Point2d, seconds: number) {
  const name = stationAt(point, seconds);
  return name ? { x: point.x - position(name, seconds).x + stations[name].x, y: point.y } : point;
}
