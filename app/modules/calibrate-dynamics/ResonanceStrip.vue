<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import StateGlyph from "@src/components/StateGlyph.vue";

export type ResonanceRow = {
  name: string;
  color: string;
  /** Fitted resonance interval and value, Hz; null before the fit. */
  fit: { lo: number; value: number; hi: number } | null;
  /** The controller's stored resonance, Hz. */
  stored: number | null;
  provisional: boolean;
};

const props = defineProps<{ rows: readonly ResonanceRow[]; measuredEnd: number }>();

const span = computed(() => {
  const values = props.rows.flatMap(r => [...(r.fit ? [r.fit.lo, r.fit.hi] : []), ...(r.stored !== null ? [r.stored] : [])]);
  values.push(props.measuredEnd);
  const step = niceStep(Math.max(...values) * 1.05 / 4);
  return { end: Math.max(step, Math.ceil(Math.max(...values) * 1.05 / step) * step), step };
});
const ticks = computed(() => Array.from({ length: Math.round(span.value.end / span.value.step) + 1 }, (_, i) => i * span.value.step));
const x = (hz: number) => 100 * Math.max(0, Math.min(hz, span.value.end)) / span.value.end;

function niceStep(raw: number) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  return [1, 2, 2.5, 5, 10].map(m => m * p).find(s => s >= raw) ?? 10 * p;
}
const hz = (v: number) => v.toFixed(0);
const title = (r: ResonanceRow) => [
  r.name,
  r.fit ? `f₀ ${hz(r.fit.value)} Hz · interval ${hz(r.fit.lo)}–${hz(r.fit.hi)} Hz` : "No fit",
  r.stored !== null ? `stored ${hz(r.stored)} Hz` + (r.fit ? (r.stored >= r.fit.lo && r.stored <= r.fit.hi ? " · inside" : " · outside") : "") : "Nothing stored",
  ...(r.provisional ? ["Provisional"] : []),
].join(" · ");
</script>

<template>
  <div class="strip" role="img" aria-label="Resonance interval per axis against the stored value">
    <div v-for="r in rows" :key="r.name" class="row" :title="title(r)">
      <span class="name" :style="{ color: r.color }">{{ r.name }}</span>
      <svg class="track" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true">
        <line class="axis" x1="0" y1="6" x2="100" y2="6" />
        <line class="measured" :x1="x(measuredEnd)" :x2="x(measuredEnd)" y1="0" y2="12"><title>Highest measured frequency</title></line>
        <template v-if="r.fit">
          <rect :class="['bar', { provisional: r.provisional }]" :x="x(r.fit.lo)" y="3"
            :width="Math.max(.4, x(r.fit.hi) - x(r.fit.lo))" height="6" :style="{ color: r.color }" />
          <line class="value" :x1="x(r.fit.value)" :x2="x(r.fit.value)" y1="1" y2="11" :style="{ color: r.color }" />
        </template>
      </svg>
      <span v-if="r.stored !== null" class="stored" :style="{ left: `calc(var(--name) + (100% - var(--name) - var(--glyph)) * ${x(r.stored) / 100})` }" />
      <StateGlyph :class="{ hidden: !r.provisional }" state="warning" :size="12" />
    </div>
    <div class="row ticks" aria-hidden="true">
      <span class="name" />
      <span class="labels">
        <span v-for="t in ticks" :key="t" :style="{ left: x(t) + '%' }">{{ t }}</span>
      </span>
      <span class="unit">Hz</span>
    </div>
  </div>
</template>

<style scoped>
.strip { --name: 4ch; --glyph: 24px; display: grid; gap: 2px; font-variant-numeric: tabular-nums; }
.row { position: relative; display: grid; grid-template-columns: var(--name) minmax(0, 1fr) var(--glyph); align-items: center;
  height: 14px; }
.name { font-weight: 600; white-space: nowrap; }
.track { width: 100%; height: 12px; display: block; }
.track * { vector-effect: non-scaling-stroke; }
.axis { stroke: var(--border-strong); stroke-width: 1px; }
.measured { stroke: var(--text-muted); stroke-width: 1px; stroke-dasharray: 3 2; }
.bar { fill: currentColor; opacity: .45; stroke: currentColor; stroke-width: 1px; }
.bar.provisional { fill: var(--warn); stroke: var(--warn); stroke-dasharray: 3 2; opacity: .35; }
.value { stroke: currentColor; stroke-width: 2px; }
.stored { position: absolute; top: 50%; width: 8px; height: 8px; margin: -4px 0 0 -4px; transform: rotate(45deg);
  border: 1.5px solid var(--text-bright); background: var(--bg-canvas); pointer-events: none; }
.hidden { visibility: hidden; }
.ticks { height: 12px; color: var(--text-muted); font-size: 10px; }
.labels { position: relative; height: 12px; }
.labels > span { position: absolute; transform: translateX(-50%); }
.unit { text-align: right; }
</style>
