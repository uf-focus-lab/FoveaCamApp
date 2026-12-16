// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Point2d } from "core/Geometry";
import type { MirrorLoop } from "./contract";
import type { Eye } from "./planner/rig";

export function voltageLimit(loop: MirrorLoop) {
  const peak = loop.samples.reduce((max, { L, R }) =>
    Math.max(max, Math.abs(L.x), Math.abs(L.y), Math.abs(R.x), Math.abs(R.y)), 0);
  return [1, 2, 5, 10, 20, 25, 50, 75, 100, 150, 200].find(v => peak <= v * 0.94) ?? 200;
}

function interpolate(a: Point2d, b: Point2d, f: number) {
  return { x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y) };
}

export function eyeTrace(loop: MirrorLoop, eye: Eye, id: string | null) {
  const samples = loop.samples.map(p => ({ t: p.t, ...p[eye] }));
  function point(t: number) {
    const i = samples.findIndex(p => p.t >= t);
    if (i < 0) return samples.at(-1)!;
    if (!i || samples[i].t === t) return samples[i];
    const a = samples[i - 1], b = samples[i];
    return { t, ...interpolate(a, b, (t - a.t) / (b.t - a.t)) };
  }
  function window(startUs: number, endUs: number, continuation = false) {
    return { startUs, endUs, continuation,
      points: [point(startUs), ...samples.filter(p => p.t > startUs && p.t < endUs), point(endUs)] };
  }
  const { periodUs } = loop;
  const windows = loop.exposures.filter(e => e.eye === eye && e.id === id).flatMap(({ startUs, endUs }) => {
    const durationUs = endUs - startUs;
    if (durationUs >= periodUs) return [window(0, periodUs)];
    const openUs = (startUs % periodUs + periodUs) % periodUs;
    const closeUs = openUs + durationUs;
    return closeUs <= periodUs ? [window(openUs, closeUs)]
      : [window(openUs, periodUs), window(0, closeUs - periodUs, true)];
  });
  return { samples, windows, cursor: windows[0]?.points[0] ?? samples[0] };
}
