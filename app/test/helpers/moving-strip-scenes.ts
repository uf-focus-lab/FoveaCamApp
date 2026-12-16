// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { readFileSync } from "node:fs";
import { steeringField } from "@modules/multi-fovea/planner/field";
import { calibratedMirrorTiming, calibratedRig } from "@modules/multi-fovea/planner/rig";
import { ROLLING_LIMITS } from "@modules/multi-fovea/planner/defaults";
import { DEFAULT_VISIT_SCAN } from "@modules/multi-fovea/planner/scan";
import type { TargetDefinition } from "@modules/multi-fovea/planner/targets";
import calibration from "../fixtures/moving-strip-rig.json";

type Point = { x: number; y: number };
type Strip = { center: Point | null; stripAxisDeg?: number };
type Frame = { atUs: number; readyUs: number; strips: Record<string, Strip> };
export type StripScene = { targets: TargetDefinition[]; frames: Frame[]; spanUs: number };
type Pose = { x: number; y: number; z: number; roll: number; yaw: number };

const { center, focal, footprint } = calibration.optics;
const frameSize = { width: 1440, height: 1080 };

export function movingStripRig(preparationUs = 20_000) {
  const eye = (name: "L" | "R") => ({ x, y }: Point) => {
    const terms = [x ** 3, x * x * y, x * y * y, y ** 3, x * x, x * y, y * y, x, y, 1];
    const coefficients = calibration.volts[name];
    const fit = (axis: "x" | "y") => terms.reduce((sum, term, index) => sum + term * coefficients[axis][index], 0);
    return { x: fit("x"), y: fit("y") };
  };
  const A2V = { L: eye("L"), R: eye("R") };
  const timing = calibratedMirrorTiming("19160280", 120, "24044020", "24155467")!;
  const rig = calibratedRig(A2V, 200, calibration.cameras, 170, timing);
  return {
    ...rig, ...timing, preparationUs, directHandoff: true, bankPollAllowanceUs: 1_000,
    motion: { ...rig.motion, handoffAdvanceUs: timing.responseDelayUs },
    objectSettleUs: ROLLING_LIMITS.objectSettleUs, shortObjectSettleUs: 3_000, autoReorder: () => true,
    field: steeringField(frameSize, center, focal, footprint, A2V, 170),
  };
}

function project(x: number, y: number, z: number) {
  return { x: center.x + focal.x * x / z, y: center.y + focal.y * y / z };
}

function angle(pixel: Point) {
  return { x: Math.atan((pixel.x - center.x) / focal.x), y: Math.atan((pixel.y - center.y) / focal.y) };
}

// Perspective-project a 3D luminous line and recover centroid/orientation from
// raster intensity alone. Five samples integrate motion over the wide exposure.
function renderStrip(path: (t: number) => Pose, time: number): Strip {
  const pixels = new Map<number, number>();
  for (let exposure = -2; exposure <= 2; exposure++) {
    const { x, y, z, roll, yaw } = path(time + exposure * .002);
    for (let i = -32; i <= 32; i++) {
      const along = i / 32 * .025;
      const point = project(x + along * Math.cos(roll) * Math.cos(yaw),
        y + along * Math.sin(roll) * Math.cos(yaw), z + along * Math.sin(yaw));
      const index = Math.round(point.x) + frameSize.width * Math.round(point.y);
      pixels.set(index, (pixels.get(index) ?? 0) + 1);
    }
  }
  let weight = 0, x = 0, y = 0, xx = 0, yy = 0, xy = 0;
  for (const [index, value] of pixels) {
    const p = angle({ x: index % frameSize.width, y: Math.floor(index / frameSize.width) });
    weight += value;
    x += value * p.x;
    y += value * p.y;
    xx += value * p.x ** 2;
    yy += value * p.y ** 2;
    xy += value * p.x * p.y;
  }
  const mean = { x: x / weight, y: y / weight };
  const axis = .5 * Math.atan2(2 * (xy / weight - mean.x * mean.y),
    (xx - yy) / weight - mean.x ** 2 + mean.y ** 2);
  return { center: mean, stripAxisDeg: axis * 180 / Math.PI };
}

export function syntheticStripScene(mode: "straight" | "rotation" | "reversal" | "fast", spanUs = 2_400_000) {
  const count = mode === "fast" ? 3 : 2;
  const targets: TargetDefinition[] = Array.from({ length: count }, (_, i) => ({
    id: String(i), label: "Strip " + i, enabled: true, eyes: "stereo", distanceMm: null, autoSelected: true,
    location: { kind: "track", kernel: "strip", roi: { x: 610 + i * 70, y: 485, width: 96, height: 96 },
      aimOffset: { x: 0, y: 0 }, maxAgeUs: 150_000, maxSpeedRadS: .5 },
    program: { kind: "strip", autoTiming: true, autoAxis: true,
      profile: { ...DEFAULT_VISIT_SCAN, scan_mode: "linear", scan_hz: mode === "fast" ? 100 : 50,
        scan_amp: mode === "fast" ? .25 : .79, scan_phase: 1.58 + i * .11, scan_window: [0, 1] } },
  }));
  const path = (i: number) => (t: number): Pose => {
    const z = 1.4 + i * .12 + .08 * Math.sin(2 * t);
    const movement = mode === "reversal" ? .025 * Math.sin(6 * t) : .025 * t;
    return {
      x: (i - (count - 1) / 2) * (mode === "fast" ? .023 : .105) + movement * (i % 2 ? -1 : 1),
      y: (i % 2 ? -.018 : .018) + .011 * Math.sin(3 * t + i),
      z, roll: Math.PI / 2 + (mode === "rotation" ? 1.7 * t * (i % 2 ? -1 : 1) : .15 * Math.sin(4 * t)),
      yaw: .18 * Math.cos(3 * t + i),
    };
  };
  const frames = Array.from({ length: Math.ceil((spanUs + 60_000) * 60 / 1e6) }, (_, i) => {
    const atUs = Math.round(i * 1e6 / 60) - 50_000;
    return { atUs, readyUs: atUs + 7_000,
      strips: Object.fromEntries(targets.map((t, index) => [t.id, renderStrip(path(index), atUs / 1e6)])) };
  });
  // Analytic projected tangent at the strip center, independent of the raster fit.
  function trueAxisDeg(id: string, atUs: number) {
    const { x, y, z, roll, yaw } = path(Number(id))(atUs / 1e6);
    const dx = (z * Math.cos(roll) - x * Math.tan(yaw)) / (x * x + z * z);
    const dy = (z * Math.sin(roll) - y * Math.tan(yaw)) / (y * y + z * z);
    return Math.atan2(dy, dx) * 180 / Math.PI;
  }
  return { targets, frames, spanUs, trueAxisDeg };
}

export function capturedStripScene(path?: string): StripScene {
  if (!path) {
    // Compact anonymous derivative of the captured wide journal. Preserve
    // tracker centers, readiness timestamps and native-detector line axes.
    const source = new URL("../fixtures/moving-strip-observations.json", import.meta.url);
    const fixture = JSON.parse(readFileSync(source, "utf8")) as {
      targets: TargetDefinition[];
      frames: [number, number, ...Array<number | null>][];
    };
    const frames = fixture.frames.map(([atUs, readyUs, ...coordinates]) => ({
      atUs, readyUs,
      strips: Object.fromEntries(fixture.targets.map((target, index) => {
        const [x, y, axis] = coordinates.slice(index * 3, index * 3 + 3);
        return [target.id, { center: x === null || y === null ? null : { x, y }, stripAxisDeg: axis ?? undefined }];
      })),
    }));
    return { targets: fixture.targets, frames, spanUs: frames.at(-1)!.atUs };
  }
  type JournalRow = {
    kind: string; targets?: TargetDefinition[];
    stamp?: { atUs: number; generatedAtUs?: number };
    observations?: { id: string; estimate: { center: Point | null; stripAxisDeg?: number } | null }[];
  };
  const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as JournalRow);
  const targets = rows[0].targets!;
  if (targets.length !== 2 || targets.some(target => target.program.kind !== "strip"))
    throw new Error("Expected the two tracked strip targets in the capture checkpoint");
  let axis = new Map<string, number>();
  const frames: Frame[] = [];
  let origin: number | undefined;
  for (const row of rows) {
    if ((row.kind === "checkpoint" || row.kind === "roster") && row.targets) {
      // Older journals lack a raw axis measurement. Use the last published
      // scan-axis setting as a proxy without reinstating old roster churn.
      axis = new Map(row.targets.flatMap(t => t.program.kind === "strip"
        ? [[t.id, t.program.profile.scan_axis_deg] as const] : []));
    }
    if (row.kind !== "wide-track" || !row.stamp || !row.observations) continue;
    origin ??= row.stamp.atUs + 50_000;
    frames.push({
      atUs: row.stamp.atUs - origin,
      readyUs: (row.stamp.generatedAtUs ?? row.stamp.atUs) - origin,
      strips: Object.fromEntries(row.observations.map(row => [row.id,
        { center: row.estimate?.center ?? null, stripAxisDeg: row.estimate?.stripAxisDeg ?? axis.get(row.id) }])),
    });
  }
  return { targets, frames, spanUs: frames.at(-1)!.atUs };
}

export function fixedTwentyHertzScene(): StripScene {
  const profiles = { ...DEFAULT_VISIT_SCAN, scan_hz: 100, scan_amp: .4, scan_window: [0, 1] as [number, number] };
  const common = { enabled: true, eyes: "stereo", distanceMm: null, amplitudeOverride: true } as const;
  const fixed = (x: number) => ({ kind: "fixed", angle: { x, y: 0 } } as const);
  return { frames: [], spanUs: 5_000_000, targets: [
    { ...common, id: "A", label: "Object", location: fixed(-.004), program: { kind: "object", exposureUs: 10_000 } },
    { ...common, id: "B", label: "Ring", location: fixed(0), program: { kind: "ring", autoTiming: true,
      profile: { ...profiles, scan_mode: "ellipse" } } },
    { ...common, id: "C", label: "Strip", location: fixed(.004), program: { kind: "strip", autoTiming: true,
      profile: { ...profiles, scan_mode: "linear" } } },
  ] };
}
