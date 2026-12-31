<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";

type Point = { t: number; value: number };
const props = defineProps<{
  title: string;
  unit: string;
  end: number;
  points: Point[];
  probes: number[];
  probeOffset?: number;
  color: string;
  reference?: Point[];
  empty?: string;
  measured?: boolean;
  relative?: boolean;
}>();
const probe = defineModel<number>({ required: true });
const host = ref<HTMLElement>();
const svg = ref<SVGSVGElement>();
const w = ref(440), h = ref(142);
const left = 54, right = 14, top = 9, bottom = 23;
let observer: ResizeObserver;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    w.value = Math.max(120, entry.contentRect.width);
    h.value = Math.max(75, entry.contentRect.height);
  });
  observer.observe(host.value!);
});
onUnmounted(() => observer.disconnect());

function ticks(min: number, max: number, count: number) {
  const stride = (max - min) / Math.max(1, count);
  const power = 10 ** Math.floor(Math.log10(stride));
  const step = [1, 2, 5, 10].find(n => n * power >= stride)! * power;
  const values = [];
  for (let i = Math.ceil(min / step); i <= Math.floor(max / step); i++) {
    values.push(Number((step * i).toPrecision(8)));
  }
  return values;
}
const range = computed(() => {
  const values = [...props.points, ...props.reference ?? []].map(p => p.value);
  const min = values.length ? Math.min(...values) : 0;
  const max = values.length ? Math.max(...values) : 1;
  const pad = (max - min) * 0.12 || 1;
  return { min: min - pad, max: max + pad };
});
const yTicks = computed(() => ticks(range.value.min, range.value.max, (h.value - top - bottom) / 23));
const xTicks = computed(() => ticks(0, props.end / 1000, (w.value - left - right) / 70));
const x = (t: number) => left + (w.value - left - right) * t / props.end;
const y = (v: number) => top + (h.value - top - bottom) * (range.value.max - v) / (range.value.max - range.value.min);
const path = (line: Point[]) => line.map(p => x(p.t) + "," + y(p.value)).join(" ");
const instant = computed(() => props.probes[probe.value - (props.probeOffset ?? 0)]);
const active = computed(() => props.points.find(p => p.t === instant.value));

function inspect(e: PointerEvent) {
  const matrix = svg.value?.getScreenCTM();
  if (!matrix || !props.probes.length) return;
  const at = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse()).x;
  probe.value = (props.probeOffset ?? 0) + props.probes.reduce((best, t, i) =>
    Math.abs(x(t) - at) < Math.abs(x(props.probes[best]) - at) ? i : best, 0);
}
</script>

<template>
  <section>
    <header>
      <strong>{{ title }}</strong>
      <span v-if="reference?.length" class="key">Model</span>
      <output :style="{ color }">{{ active ? active.value.toFixed(2) : '—' }} {{ unit }}</output>
    </header>
    <div ref="host" class="plot">
      <svg v-if="points.length" ref="svg" width="100%" height="100%" :viewBox="[0, 0, w, h].join(' ')"
        :class="{ interactive: probes.length }" :aria-label="title" role="img"
        @pointerdown="inspect" @pointermove="inspect">
        <g v-for="v of yTicks" :key="'y' + v">
          <line :x1="left - 4" :x2="w - right" :y1="y(v)" :y2="y(v)" :class="{ zero: v === 0 }" />
          <text :x="left - 8" :y="y(v)" text-anchor="end" dy=".35em">{{ v }}</text>
        </g>
        <g v-for="ms of xTicks" :key="ms">
          <line :x1="x(1000 * ms)" :x2="x(1000 * ms)" :y1="top" :y2="h - bottom + 4" />
          <text :x="x(1000 * ms)" :y="h - 5" text-anchor="middle">{{ ms }}</text>
        </g>
        <text :x="left - 16" :y="h - 5" text-anchor="end">{{ relative ? 'Δms' : 'ms' }}</text>
        <rect :x="left" :y="top" :width="w - left - right" :height="h - top - bottom" />
        <polyline v-if="reference?.length" :points="path(reference)" stroke="var(--text-strong)" stroke-dasharray="3 3" />
        <polyline :points="path(points)" :stroke="color" :opacity="measured ? 0.65 : 1" />
        <g v-if="measured">
          <circle v-for="p in points" :key="p.t" :cx="x(p.t)" :cy="y(p.value)" :fill="color" r="2.5" />
        </g>
        <line v-if="instant != null" :x1="x(instant)" :x2="x(instant)" :y1="top" :y2="h - bottom" class="probe" />
        <circle v-if="active" :cx="x(active.t)" :cy="y(active.value)" r="4.5" :fill="color" stroke="white" />
      </svg>
      <span v-else class="empty">{{ empty }}</span>
    </div>
  </section>
</template>

<style scoped>
section { display: grid; grid-template-rows: var(--h-control) minmax(var(--w-label), 1fr); gap: var(--sp-4); min-height: 0; }
header { display: flex; align-items: center; gap: var(--sp-12); color: var(--text-strong); }
output { margin-left: auto; }
.key { color: var(--text-muted); font-size: var(--fs-label); }
.key::before { content: ""; display: inline-block; width: 19px; border-top: 1px dashed; vertical-align: middle; margin-right: var(--sp-4); }
.plot { min-width: 0; min-height: 0; position: relative; }
svg { position: absolute; inset: 0; overflow: visible; }
.interactive { cursor: crosshair; }
text { fill: var(--text-muted); font-size: var(--fs-label); }
line { stroke: var(--border); }
rect, .zero { stroke: var(--border-muted); fill: none; }
polyline { stroke-width: 1.7; fill: none; stroke-linejoin: round; }
.probe { stroke: var(--text-muted); stroke-dasharray: 2 3; }
.empty { position: absolute; inset: 0; display: grid; place-content: center; text-align: center;
  padding: var(--sp-8); background: var(--bg-panel-alt); color: var(--text-muted); }
</style>
