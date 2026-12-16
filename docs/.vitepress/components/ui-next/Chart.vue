<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, provide, ref, useId, watch } from 'vue';
import { chartContext, type ChartDomain, type ChartLayout } from './chart';

const props = withDefaults(defineProps<{
  title?: string;
  xDomain: ChartDomain;
  yDomain: ChartDomain;
  xLabel?: string;
  yLabel?: string;
  xTicks?: readonly number[];
  yTicks?: readonly number[];
  height?: number;
  ariaLabel?: string;
  ariaDescribedby?: string;
}>(), { height: 96 });
const emit = defineEmits<{ plotLayout: [ChartLayout] }>();

const root = ref<HTMLElement>();
const graphic = ref<SVGSVGElement>();
const width = ref(480);
const clipId = useId();
let observer: ResizeObserver | undefined;

function measure() {
  if (root.value?.clientWidth) width.value = root.value.clientWidth;
}
onMounted(() => {
  measure();
  emitLayout();
  observer = new ResizeObserver(measure);
  if (root.value) observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());

function normalized(domain: ChartDomain): ChartDomain {
  const [first, last] = domain;
  if (!Number.isFinite(first) || !Number.isFinite(last)) return [0, 1];
  return first === last ? [first - .5, last + .5] : domain;
}

const xDomain = computed(() => normalized(props.xDomain));
const yDomain = computed(() => normalized(props.yDomain));
const height = computed(() => Number.isFinite(props.height) ? Math.max(1, props.height) : 96);
const labelWidth = (label: string) => label.length * 6.5;
const tickText = (value: number) => String(Number(value.toPrecision(6)));

function ticks(domain: ChartDomain, requested: readonly number[] | undefined, intervals: number) {
  const [first, last] = domain;
  const values = requested ?? Array.from({ length: intervals + 1 }, (_, index) => first + (last - first) * index / intervals);
  return [...new Set(values)]
    .filter(value => Number.isFinite(value) && value >= Math.min(first, last) && value <= Math.max(first, last))
    .sort((a, b) => (a - b) * Math.sign(last - first))
    .map(value => ({ value, label: tickText(value) }));
}
const xCandidates = computed(() => ticks(xDomain.value, props.xTicks, Math.min(6, Math.max(1, Math.floor(width.value / 70)))));
const yCandidates = computed(() => ticks(yDomain.value, props.yTicks, Math.min(4, Math.max(1, Math.floor(height.value / 25)))));
const plot = computed(() => {
  const xAxis = xCandidates.value;
  const firstX = xAxis[0]?.label ?? '';
  const lastX = xAxis.at(-1)?.label ?? '';
  const yWidth = Math.max(labelWidth(props.yLabel ?? ''), ...yCandidates.value.map(tick => labelWidth(tick.label)));
  const left = Math.max(yWidth + (yWidth ? 8 : 0), labelWidth(firstX) / 2 + (props.xLabel ? labelWidth(props.xLabel) + 12 : 2));
  const right = Math.max(left + 1, width.value - labelWidth(lastX) / 2 - 2);
  const top = props.yLabel || yCandidates.value.length ? 7 : 0;
  return { left, right, top, bottom: top + height.value, width: right - left, height: height.value };
});

const svgHeight = computed(() => plot.value.bottom + (props.xLabel || xCandidates.value.length ? 21 : yCandidates.value.length ? 7 : 0));
function emitLayout() {
  emit('plotLayout', { ...plot.value, chartWidth: width.value, chartHeight: svgHeight.value });
}
watch([plot, svgHeight, width], emitLayout, { flush: 'post' });

const xBaseline = computed(() => plot.value.bottom + 17);
const mapX = (value: number) => plot.value.left + plot.value.width * (value - xDomain.value[0]) / (xDomain.value[1] - xDomain.value[0]);
const mapY = (value: number) => plot.value.bottom - plot.value.height * (value - yDomain.value[0]) / (yDomain.value[1] - yDomain.value[0]);
const xTicks = computed(() => {
  const kept: typeof xCandidates.value = [];
  let lastRight = -Infinity;
  const lastTick = xCandidates.value.at(-1);
  for (const tick of xCandidates.value) {
    const middle = mapX(tick.value);
    const half = labelWidth(tick.label) / 2;
    if (middle - half < lastRight + 5) continue;
    if (lastTick && tick !== lastTick && kept.length && middle + half + 5 > mapX(lastTick.value) - labelWidth(lastTick.label) / 2) continue;
    kept.push(tick);
    lastRight = middle + half;
  }
  return kept;
});
const yTicks = computed(() => {
  let lastY = Infinity;
  return yCandidates.value.filter(tick => {
    const y = mapY(tick.value);
    if (lastY - y < 13) return false;
    lastY = y;
    return true;
  });
});
const yLabels = computed(() => yTicks.value.filter(tick => !props.yLabel || mapY(tick.value) >= 21));

function pointerX(event: PointerEvent) {
  const matrix = graphic.value?.getScreenCTM();
  if (!matrix) return;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  const [first, last] = xDomain.value;
  const value = first + (point.x - plot.value.left) * (last - first) / plot.value.width;
  if (Number.isFinite(value)) return value;
}

provide(chartContext, { clipPath: `url(#${clipId})`, plot: () => plot.value, xDomain: () => xDomain.value, mapX, mapY, pointerX });
</script>

<template>
  <section ref="root" class="ui-chart">
    <div v-if="title || $slots.header" class="chart-header">
      <h3 v-if="title">{{ title }}</h3>
      <slot name="header" />
    </div>
    <svg ref="graphic" class="chart-graphic" :viewBox="`0 0 ${width} ${svgHeight}`"
      :height="svgHeight" role="group" :aria-label="ariaLabel || title || undefined" :aria-describedby="ariaDescribedby">
      <defs>
        <clipPath :id="clipId"><rect :x="plot.left" :y="plot.top" :width="plot.width" :height="plot.height" /></clipPath>
      </defs>
      <g class="chart-guides" aria-hidden="true">
        <path v-for="tick in xTicks" :key="tick.value" :d="`M${mapX(tick.value)} ${plot.top}V${plot.bottom + 4}`" />
        <path v-for="tick in yTicks" :key="tick.value" :d="`M${plot.left - 4} ${mapY(tick.value)}H${plot.right}`" />
      </g>
      <g class="chart-plot"><slot /></g>
      <g class="chart-labels" aria-hidden="true">
        <text v-if="xLabel" class="axis-name x-axis-name" :x="plot.left - labelWidth(xCandidates[0]?.label ?? '') / 2 - 8"
          :y="xBaseline" text-anchor="end">{{ xLabel }}</text>
        <text v-for="tick in xTicks" :key="tick.value" class="x-tick" :x="mapX(tick.value)" :y="xBaseline" text-anchor="middle">{{ tick.label }}</text>
        <text v-if="yLabel" class="axis-name y-axis-name" :x="plot.left - 8" y="11" text-anchor="end">{{ yLabel }}</text>
        <text v-for="tick in yLabels" :key="tick.value" class="y-tick" :x="plot.left - 8" :y="mapY(tick.value)"
          dominant-baseline="central" text-anchor="end">{{ tick.label }}</text>
      </g>
    </svg>
  </section>
</template>

<style scoped>
.ui-chart { min-width: 0; }
.chart-header { display: flex; align-items: baseline; justify-content: space-between; gap: 4px 12px; margin-block-end: 4px; }
.chart-header h3 { margin: 0; border: 0; padding: 0; color: var(--ui-text); font: 600 12px/1.4 system-ui, sans-serif; letter-spacing: normal; }
.chart-graphic { display: block; inline-size: 100%; }
.chart-guides { fill: none; stroke: var(--ui-divider); stroke-width: 1; pointer-events: none; }
.chart-labels { fill: var(--ui-muted); font-size: 10px; font-variant-numeric: tabular-nums; pointer-events: none; }
.axis-name { fill: var(--ui-text); font-weight: 550; }
</style>
