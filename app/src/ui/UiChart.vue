<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, provide, ref, useId } from "vue";
import { chartContext, labelWidth, niceTicks, normalizeDomain, tickLabel, type Domain } from "./chart";

const props = defineProps<{
  x: Domain;
  y: Domain;
  xUnit?: string;
  yUnit?: string;
  xTicks?: readonly number[];
  yTicks?: readonly number[];
  /** Fixed plot height; without it the chart fills its container. */
  height?: number;
  /** Why there is nothing to plot; shown inside the plot. */
  empty?: string;
  label: string;
}>();

const root = ref<HTMLElement>();
const size = ref({ width: 320, height: props.height ?? 120 });
const clipId = useId();
let observer: ResizeObserver | undefined;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    if (width && height) size.value = { width, height };
  });
  observer.observe(root.value!);
});
onBeforeUnmount(() => observer?.disconnect());

const xDomain = computed(() => normalizeDomain(props.x));
const yDomain = computed(() => normalizeDomain(props.y));
const GUTTER_BOTTOM = 18, TOP = 6, RIGHT = 6;

const yTickValues = computed(() =>
  props.yTicks ?? niceTicks(yDomain.value, Math.max(1, Math.floor((size.value.height - GUTTER_BOTTOM - TOP) / 28))));
const plot = computed(() => {
  const yWidth = Math.max(labelWidth(props.yUnit ?? ""), ...yTickValues.value.map((v) => labelWidth(tickLabel(v))));
  const left = Math.ceil(yWidth + 8);
  const right = Math.max(left + 1, size.value.width - Math.max(RIGHT, labelWidth(tickLabel(xDomain.value[1])) / 2));
  const top = TOP;
  const bottom = Math.max(top + 1, size.value.height - GUTTER_BOTTOM);
  return { left, right, top, bottom, width: right - left, height: bottom - top };
});
const mapX = (v: number) => {
  const [a, b] = xDomain.value;
  return plot.value.left + (plot.value.width * (v - a)) / (b - a);
};
const mapY = (v: number) => {
  const [a, b] = yDomain.value;
  return plot.value.bottom - (plot.value.height * (v - a)) / (b - a);
};
const inside = (d: Domain, v: number) => v >= Math.min(...d) - 1e-9 && v <= Math.max(...d) + 1e-9;

const xTickValues = computed(() =>
  (props.xTicks ?? niceTicks(xDomain.value, Math.max(1, Math.floor(plot.value.width / 72)))).filter((v) => inside(xDomain.value, v)));
const xLabels = computed(() => {
  const kept: { value: number; text: string; at: number }[] = [];
  let lastRight = -Infinity;
  for (const value of xTickValues.value) {
    const text = tickLabel(value), at = mapX(value), half = labelWidth(text) / 2;
    if (at - half < lastRight + 6 || at - half < 0 || at + half > size.value.width) continue;
    if (props.xUnit && at + half + 6 > plot.value.right - labelWidth(props.xUnit)) continue;
    kept.push({ value, text, at });
    lastRight = at + half;
  }
  return kept;
});
const yLabels = computed(() => {
  let last = Infinity;
  return yTickValues.value.filter((v) => inside(yDomain.value, v)).flatMap((value) => {
    const at = mapY(value);
    if (last - at < 13 || (props.yUnit && at < plot.value.top + 14)) return [];
    last = at;
    return [{ value, text: tickLabel(value), at }];
  });
});
const zero = computed(() => (inside(yDomain.value, 0) && Math.min(...yDomain.value) < 0 ? mapY(0) : null));

function xAt(event: PointerEvent): number {
  const box = root.value!.getBoundingClientRect();
  const [a, b] = xDomain.value;
  return a + ((event.clientX - box.left - plot.value.left) * (b - a)) / plot.value.width;
}

provide(chartContext, { clipPath: `url(#${clipId})`, plot: () => plot.value, x: mapX, y: mapY });
</script>

<template>
  <div ref="root" class="ui-chart" :style="height ? { height: height + GUTTER_BOTTOM + TOP + 'px' } : undefined">
    <svg :viewBox="`0 0 ${size.width} ${size.height}`" :width="size.width" :height="size.height" role="img" :aria-label="label">
      <defs>
        <clipPath :id="clipId"><rect :x="plot.left" :y="plot.top" :width="plot.width" :height="plot.height" /></clipPath>
      </defs>
      <g class="guides" aria-hidden="true">
        <path v-for="t in xLabels" :key="'x' + t.value" :d="`M${t.at} ${plot.top}V${plot.bottom + 3}`" />
        <path v-for="t in yLabels" :key="'y' + t.value" :d="`M${plot.left - 3} ${t.at}H${plot.right}`" />
        <path v-if="zero !== null" class="zero" :d="`M${plot.left} ${zero}H${plot.right}`" />
      </g>
      <g v-if="!empty" class="marks"><slot :x="mapX" :y="mapY" :plot="plot" :x-at="xAt" /></g>
      <g class="labels" aria-hidden="true">
        <text v-for="t in yLabels" :key="t.value" :x="plot.left - 6" :y="t.at" text-anchor="end" dominant-baseline="central">{{ t.text }}</text>
        <text v-for="t in xLabels" :key="t.value" :x="t.at" :y="plot.bottom + 13" text-anchor="middle">{{ t.text }}</text>
        <text v-if="yUnit" class="unit" :x="plot.left - 6" :y="plot.top + 4" text-anchor="end">{{ yUnit }}</text>
        <text v-if="xUnit" class="unit" :x="plot.right" :y="plot.bottom + 13" text-anchor="end">{{ xUnit }}</text>
      </g>
    </svg>
    <span v-if="empty" class="empty" :style="{ left: plot.left + 'px', top: plot.top + 'px', width: plot.width + 'px', height: plot.height + 'px' }">{{ empty }}</span>
  </div>
</template>

<style scoped>
.ui-chart { position: relative; min-width: 0; min-height: 0; block-size: 100%; }
svg { position: absolute; inset: 0; display: block; overflow: visible; }
.guides { fill: none; stroke: var(--ui-divider, var(--border)); stroke-width: 1; }
.guides .zero { stroke: var(--ui-border, var(--border-muted)); }
.labels { fill: var(--ui-muted, var(--text-muted)); font: var(--fs-xs) var(--ui-mono, var(--font-mono)); font-variant-numeric: tabular-nums; }
.labels .unit { fill: var(--ui-text, var(--text)); paint-order: stroke; stroke: var(--ui-bg, var(--bg-app)); stroke-width: 3px; }
.empty { position: absolute; display: grid; place-items: center; text-align: center; color: var(--ui-muted, var(--text-muted)); font-size: var(--fs-label); }
</style>
