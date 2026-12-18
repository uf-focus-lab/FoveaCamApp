<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
type Point = { x: number; y: number; title?: string };
const props = defineProps<{
  title: string;
  end: number;
  series: { name: string; color: string; dots: Point[]; line: Point[]; band?: { x: number; lo: number; hi: number }[];
    mark?: { lo: number; value: number; hi: number } }[];
}>();
const limits = computed(() => {
  const ys = props.series.flatMap(s => [...s.dots, ...s.line].map(p => p.y));
  if (!ys.length) return;
  const lo = Math.min(...ys), hi = Math.max(...ys);
  const mid = Math.round((lo + hi) / 2), span = Math.max(1, Math.ceil(Math.max(hi - mid, mid - lo)));
  return { mid, span, ticks: [mid - span, mid, mid + span] };
});
const x = (v: number) => 100 * v / props.end;
const y = (v: number) => Math.max(-2, Math.min(102, 50 - 46 * (v - limits.value!.mid) / limits.value!.span));
const path = (points: Point[]) => points.map(p => x(p.x) + "," + y(p.y)).join(" ");
const area = (band: { x: number; lo: number; hi: number }[]) =>
  [...band.map(b => x(b.x) + "," + y(b.hi)), ...[...band].reverse().map(b => x(b.x) + "," + y(b.lo))].join(" ");
</script>

<template>
  <div class="graph">
    <svg v-if="limits" width="100%" height="100%" role="img" :aria-label="title">
      <g v-for="v in limits.ticks" :key="v">
        <line x2="100%" :y1="y(v) + '%'" :y2="y(v) + '%'" />
        <text x="-6" :y="y(v) + '%'" dy=".35em" text-anchor="end">{{ v }}</text>
      </g>
      <g v-for="fraction in [0, .5, 1]" :key="fraction">
        <line :x1="100 * fraction + '%'" :x2="100 * fraction + '%'" y2="100%" />
        <text :x="100 * fraction + '%'" y="100%" dy="14" text-anchor="middle">{{ +(fraction * end).toFixed(1) }}</text>
      </g>
      <g v-for="s in series" :key="s.name" :style="{ color: s.color }">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" width="100%" height="100%">
          <rect v-if="s.mark && s.mark.lo < end" class="span" :x="x(s.mark.lo)" y="0"
            :width="Math.max(.3, x(Math.min(s.mark.hi, end)) - x(s.mark.lo))" height="100" />
          <line v-if="s.mark && s.mark.value <= end" class="mark" :x1="x(s.mark.value)" :x2="x(s.mark.value)" y1="0" y2="100"
            vector-effect="non-scaling-stroke" />
          <polygon v-if="s.band?.length" class="band" :points="area(s.band)" />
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
.graph { position: relative; margin: 7px 15px 16px 39px; height: clamp(65px, 12vh, 210px); }
svg { position: absolute; inset: 0; display: block; overflow: visible; }
text { fill: var(--text-muted); font: 10px var(--font-mono); }
line { stroke: var(--border-strong); }
polyline { stroke: currentColor; stroke-width: 1.5; fill: none; }
.band { fill: currentColor; opacity: .18; stroke: none; }
.span { fill: currentColor; opacity: .1; }
.mark { stroke: currentColor; stroke-width: 1; stroke-dasharray: 3 3; }
circle { fill: currentColor; stroke: var(--bg-panel-alt); stroke-width: .65; }
span { position: absolute; inset: 0; }
</style>
