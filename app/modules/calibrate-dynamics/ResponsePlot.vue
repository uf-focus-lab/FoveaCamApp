<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
type Point = { x: number; y: number; title?: string };
const props = defineProps<{
  title: string;
  end: number;
  /** Unit printed after the last tick of each axis. */
  xUnit?: string;
  yUnit?: string;
  /** Preferred y tick steps, e.g. 90 for degrees. */
  ySteps?: readonly number[];
  /** Always inside the y range, so that the first points do not set the axis. */
  include?: readonly [number, number];
  /** The y range while there is nothing to draw; without it the plot is empty. */
  rest?: readonly [number, number];
  series: { name: string; color: string; dots: Point[]; line: Point[]; hollow?: boolean }[];
}>();

/** The smallest of 1, 2, 2.5, 5 × 10ⁿ (or a preferred step) at least `raw`. */
function niceStep(raw: number, preferred?: readonly number[]) {
  const fit = preferred?.find(s => s >= raw);
  if (fit) return fit;
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  return [1, 2, 2.5, 5, 10].map(m => m * p).find(s => s >= raw) ?? 10 * p;
}
const xTicks = computed(() => {
  const step = niceStep(props.end / 5);
  return Array.from({ length: Math.floor(props.end / step + 1e-9) + 1 }, (_, i) => i * step);
});
/** Noise this far past the last tick adds no other: it is drawn in the margin. */
const OVER = 0.02;
const limits = computed(() => {
  const drawn = props.series.flatMap(s => [...s.dots, ...s.line].map(p => p.y)).filter(Number.isFinite);
  const ys = [...(drawn.length ? drawn : props.rest ?? []), ...props.include ?? []];
  if (!ys.length) return;
  const lo = Math.min(...ys), hi = Math.max(...ys);
  const step = niceStep(Math.max(hi - lo, 1e-6) / 2 * (1 - OVER), props.ySteps);
  const from = Math.floor(lo / step) * step, to = Math.max(from + step, Math.ceil(hi / step - 2 * OVER) * step);
  const ticks = Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => +(from + i * step).toFixed(6));
  return { from, to, ticks };
});
/** Hollow series last: their open rings and dashed lines over the filled ones leave both visible where they coincide. */
const layers = computed(() => [...props.series].sort((a, b) => Number(!!a.hollow) - Number(!!b.hollow)));
const x = (v: number) => 100 * v / props.end;
const y = (v: number) => Math.max(-2, Math.min(102, 96 - 92 * (v - limits.value!.from) / (limits.value!.to - limits.value!.from)));
const path = (points: Point[]) => points.map(p => x(p.x) + "," + y(p.y)).join(" ");
const label = (v: number, last: boolean, unit?: string) => String(+v.toFixed(2)) + (last && unit ? " " + unit : "");
</script>

<template>
  <div class="graph">
    <svg v-if="limits" width="100%" height="100%" role="img" :aria-label="title">
      <g v-for="(v, i) in limits.ticks" :key="v">
        <line x2="100%" :y1="y(v) + '%'" :y2="y(v) + '%'" />
        <text x="-6" :y="y(v) + '%'" dy=".35em" text-anchor="end">{{ label(v, i === limits.ticks.length - 1, yUnit) }}</text>
      </g>
      <g v-for="(v, i) in xTicks" :key="v">
        <line :x1="x(v) + '%'" :x2="x(v) + '%'" y2="100%" />
        <text :x="x(v) + '%'" y="100%" dy="14" text-anchor="middle">{{ label(v, i === xTicks.length - 1, xUnit) }}</text>
      </g>
      <g v-for="s in layers" :key="s.name" :style="{ color: s.color }" :class="{ hollow: s.hollow }">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" width="100%" height="100%">
          <polyline v-if="s.line.length" :points="path(s.line)" vector-effect="non-scaling-stroke" />
        </svg>
        <circle v-for="(p, i) in s.dots" :key="i" :cx="x(p.x) + '%'" :cy="y(p.y) + '%'" r="2.5">
          <title>{{ s.name }} · {{ p.title ?? (p.x.toFixed(2) + ' · ' + p.y.toFixed(2)) }}</title>
        </circle>
      </g>
    </svg>
    <span v-else />
  </div>
</template>

<style scoped>
.graph { position: relative; margin: 7px 22px 16px 39px; min-height: 40px; max-height: 50cqi; } /* 2:1 of the column that holds it: flatter hides a curve, higher says no more */
svg { position: absolute; inset: 0; display: block; overflow: visible; }
text { fill: var(--text-muted); font: var(--fs-xs) var(--font-mono); }
line { stroke: var(--border-strong); }
polyline { stroke: currentColor; stroke-width: 1.5; fill: none; }
circle { fill: currentColor; stroke: var(--bg-panel-alt); stroke-width: .65; }
.hollow circle { fill: none; stroke: currentColor; stroke-width: 1.25; r: 3.25; }
.hollow polyline { stroke-dasharray: 5 4; }
span { position: absolute; inset: 0; }
</style>
