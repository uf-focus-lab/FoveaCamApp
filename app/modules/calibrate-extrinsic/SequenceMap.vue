<!-- The platform's angles seen from the rig: pan to the right, tilt up, zero in the middle. -->
<script setup lang="ts">
import { computed } from "vue";
import type { PlatformBox } from "./contract";
import { mapReach, type MapPoint } from "./sequence-view";

const props = defineProps<{ box: PlatformBox | null; points: MapPoint[]; cols: number; rows: number }>();

const reach = computed(() => mapReach(props.box));
const viewBox = computed(() => `${-reach.value} ${-reach.value} ${reach.value * 2} ${reach.value * 2}`);
const pitch = computed(() => {
  const { box, cols, rows } = props;
  if (!box) return reach.value;
  const gap = ([from, to]: [number, number], n: number) => n > 1 && to > from ? (to - from) / (n - 1) : Infinity;
  return Math.min(gap(box.pan, cols), gap(box.tilt, rows), reach.value);
});
const r = computed(() => Math.min(pitch.value * 0.32, reach.value * 0.055));
const track = computed(() => props.points.map(({ pan, tilt }) => `${pan},${-tilt}`).join(" "));
</script>

<template>
  <svg class="sequence-map" :viewBox="viewBox" role="img" aria-label="Pan and tilt angles">
    <path class="axes" :d="`M${-reach} 0H${reach}M0 ${-reach}V${reach}`" />
    <rect v-if="box" class="box" :x="box.pan[0]" :y="-box.tilt[1]" :width="box.pan[1] - box.pan[0]" :height="box.tilt[1] - box.tilt[0]" />
    <polyline class="track" :points="track" />
    <g v-for="(point, i) in points" :key="i" :class="point.state" :transform="`translate(${point.pan} ${-point.tilt})`">
      <title>{{ point.title }}</title>
      <circle class="reach" :r="pitch / 2" />
      <path v-if="point.state === 'skipped'" :d="`M${-r} ${-r}L${r} ${r}M${r} ${-r}L${-r} ${r}`" />
      <circle v-else :r="point.state === 'current' ? r * 1.5 : r" />
      <circle v-if="point.state === 'current'" class="dot" :r="r * 0.6" />
    </g>
  </svg>
</template>

<style scoped>
.sequence-map { display: block; box-sizing: border-box; aspect-ratio: 1; border: 1px solid var(--border-strong); background: var(--bg-panel-alt); }
.sequence-map * { fill: none; stroke-width: 1px; vector-effect: non-scaling-stroke; }
.axes { stroke: var(--tint-4); stroke-dasharray: 2 3; }
.box { stroke: var(--text-muted); }
.track { stroke: var(--tint-4); }
.reach { stroke: none; pointer-events: all; }
.pending circle:not(.reach) { stroke: var(--text-faint); fill: var(--bg-panel-alt); }
.sampled circle:not(.reach) { fill: var(--ok); }
.skipped path { stroke: var(--danger-text); stroke-width: 2px; }
.current circle:not(.reach) { stroke: var(--accent-bright); stroke-width: 2px; fill: var(--bg-panel-alt); }
.current circle.dot { stroke: none; fill: var(--accent-bright); }
</style>
