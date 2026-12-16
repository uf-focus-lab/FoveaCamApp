<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import UiButton from '../../../../app/src/ui/UiButton.vue';
import Chart from './Chart.vue';
import Plot from './Plot.vue';
import type { ChartLayout, ChartPoint } from './chart';

const duration = 8000;
const interval = 250;
const domain = [-duration / 1000, 0] as const;
const reference: ChartPoint[] = [[domain[0], 0], [0, 0]];
const clock = ref(16000);
const anchor = ref<number>();
const cursor = ref<number>();
const held = ref(false);
const layout = ref<ChartLayout>();
const end = computed(() => anchor.value ?? clock.value);
const mode = computed(() => held.value ? 'Held' : anchor.value === undefined ? 'Live' : 'Inspect');
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => { timer = setInterval(() => { clock.value += interval; }, interval); });
onBeforeUnmount(() => clearInterval(timer));

// Replay an irregular sensor clock with one outage per source cycle.
const samples = computed(() => {
  const first = Math.ceil((end.value - duration) / interval);
  const last = Math.floor(end.value / interval);
  return Array.from({ length: last - first + 1 }, (_, i) => {
    const index = first + i;
    const time = index * interval - index % 7 * 3;
    const cycle = time % 12000;
    return { time, value: cycle >= 1000 && cycle < 2450
      ? null : Math.round(9 * Math.sin(time / 800) + 5 * Math.sin(time / 440)) };
  }).filter(sample => sample.time >= end.value - duration);
});
const points = computed<ChartPoint[]>(() => samples.value.map(({ time, value }) => [(time - end.value) / 1000, value]));
const reading = computed(() => cursor.value === undefined ? samples.value.at(-1)
  : samples.value.find(sample => sample.time === cursor.value));
const valueLabel = computed(() => reading.value?.value == null ? 'No sample' : `${reading.value.value} px`);
const timeLabel = computed(() => reading.value ? `t ${(reading.value.time / 1000).toFixed(3)} s` : '—');
const mark = computed(() => {
  if (cursor.value === undefined || !layout.value || !reading.value) return;
  const plot = layout.value;
  return {
    x: plot.right - plot.width * (end.value - cursor.value) / duration,
    y: reading.value.value == null ? undefined : plot.bottom - plot.height * (reading.value.value + 20) / 40,
  };
});

function release() {
  held.value = false;
  cursor.value = undefined;
  anchor.value = undefined;
}

function inspect() {
  anchor.value ??= clock.value;
  cursor.value ??= reading.value?.time;
}

function point(event: MouseEvent) {
  if (!layout.value) return;
  const matrix = (event.currentTarget as SVGRectElement).getScreenCTM();
  if (!matrix) return;
  const { x } = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  inspect();
  const fraction = (x - layout.value.left) / layout.value.width;
  const time = end.value - duration * (1 - Math.max(0, Math.min(1, fraction)));
  let nearest = samples.value[0];
  for (const sample of samples.value) {
    if (Math.abs(sample.time - time) < Math.abs(nearest.time - time)) nearest = sample;
  }
  cursor.value = nearest.time;
}

function hover(event: PointerEvent) {
  if (!held.value && event.pointerType !== 'touch') point(event);
}

function pinAtPointer(event: MouseEvent) {
  if (held.value) release();
  else {
    point(event);
    held.value = true;
  }
}

function toggleHold() {
  if (held.value) release();
  else {
    inspect();
    held.value = true;
  }
}

function leave(event: PointerEvent) {
  if (!held.value && !(event.currentTarget as SVGRectElement).matches(':focus-visible')) release();
}

function keydown(event: KeyboardEvent) {
  if (event.key === 'Escape') release();
  else if (event.key === ' ' || event.key === 'Enter') toggleHold();
  else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
    inspect();
    const index = samples.value.findIndex(sample => sample.time === cursor.value);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? samples.value.length - 1
      : Math.max(0, Math.min(samples.value.length - 1, index + (event.key === 'ArrowLeft' ? -1 : 1)));
    cursor.value = samples.value[next].time;
  } else return;
  event.preventDefault();
}
</script>

<template>
  <div class="history-specimen" :data-state="mode.toLowerCase()">
    <Chart title="Offset history" aria-label="Offset history from simulated samples"
      :x-domain="domain" :y-domain="[-20, 20]" x-label="s" y-label="px"
      :x-ticks="[-8, -6, -4, -2, 0]" :y-ticks="[-15, 0, 15]" :height="112" @plot-layout="layout = $event">
      <template #header>
        <div class="history-readout">
          <span class="history-mode">{{ mode }}</span>
          <span class="history-value">{{ valueLabel }}</span>
          <span class="history-time">{{ timeLabel }}</span>
        </div>
      </template>
      <Plot :points="reference" color="var(--ui-muted)" dashed />
      <Plot :points="points" />
      <g v-if="mark && layout" class="history-marker" aria-hidden="true">
        <line :x1="mark.x" :x2="mark.x" :y1="layout.top" :y2="layout.bottom" />
        <circle v-if="mark.y !== undefined" :cx="mark.x" :cy="mark.y" r="3" />
      </g>
      <rect v-if="layout" class="history-target" :x="layout.left" :y="layout.top" :width="layout.width" :height="layout.height"
        tabindex="0" role="slider" aria-label="Inspect offset sample"
        :aria-valuemin="samples[0]?.time" :aria-valuemax="samples.at(-1)?.time"
        :aria-valuenow="reading?.time" :aria-valuetext="`${valueLabel}, ${timeLabel}`"
        @pointermove="hover" @pointerleave="leave" @click="pinAtPointer"
        @focus="inspect" @blur="!held && release()" @keydown="keydown" />
    </Chart>
    <div class="history-actions">
      <UiButton @click="toggleHold">{{ held ? 'Resume view' : 'Hold view' }}</UiButton>
      <span>Source t {{ (clock / 1000).toFixed(2) }} s</span>
    </div>
  </div>
</template>

<style scoped>
.history-specimen { min-inline-size: 0; }
.history-readout, .history-actions { display: flex; align-items: center; gap: 8px; }
.history-readout { white-space: nowrap; color: var(--ui-muted); font-size: 11px; }
.history-readout > span, .history-actions > span { overflow: hidden; text-overflow: ellipsis; }
.history-mode { inline-size: 6ch; }
.history-value { inline-size: 10ch; text-align: end; color: var(--ui-text); }
.history-time { inline-size: 11ch; text-align: end; }
.history-actions { justify-content: space-between; color: var(--ui-muted); }
.history-actions button { min-inline-size: 106px; }
.history-actions > span { inline-size: 17ch; text-align: end; white-space: nowrap; }
.history-marker { pointer-events: none; stroke: var(--ui-accent); }
.history-marker circle { fill: var(--ui-bg); stroke-width: 1.5; }
.history-target { fill: transparent; stroke: transparent; cursor: crosshair; outline: none; }
.history-target:focus-visible { stroke: var(--ui-focus); outline: none; }
@media (max-width: 360px) {
  .history-specimen :deep(.chart-header) { flex-wrap: wrap; }
}
</style>
