<script setup lang="ts">
import { computed, ref } from 'vue';
import Chart from './Chart.vue';
import Plot from './Plot.vue';
import PlotRange, { type PlotRangeHandle } from './PlotRange.vue';
import type { ChartDomain, ChartPoint } from './chart';

type Exposure = { label: string; window: ChartDomain };
const domain = [0, 12] as const;
const markers = [0, 2, 4, 6, 8, 10, 12];
const drive: ChartPoint[] = [[0, .25], [3, .86], [6, .25], [9, .86], [12, .25]];
const props = defineProps<{ mode?: 'resize' | 'translate' }>();
const title = computed(() => props.mode === 'resize' ? 'Resize an edge' : props.mode === 'translate' ? 'Move a window' : 'Exposure schedule');
const handles = computed<PlotRangeHandle[]>(() => {
  if (props.mode === 'resize') return ['start', 'end'];
  if (props.mode === 'translate') return ['body'];
  return ['start', 'body', 'end'];
});
const windows = ref<Exposure[]>([
  { label: 'Exposure 1', window: [.7, 2.4] },
  { label: 'Exposure 2', window: [3.7, 6.8] },
  { label: 'Exposure 3', window: [8.6, 11.2] },
]);
const active = ref(1);
const selected = computed(() => windows.value[active.value]);
const format = (value: number) => value.toFixed(2);

function bounds(index: number): ChartDomain {
  return [windows.value[index - 1]?.window[1] ?? domain[0], windows.value[index + 1]?.window[0] ?? domain[1]];
}
</script>

<template>
  <Chart class="timing" :data-mode="mode" :title="title" :x-domain="domain" :y-domain="[0, 1]"
    x-label="ms" :x-ticks="markers" :y-ticks="[]" :height="82">
    <template #header>
      <div class="summary" aria-live="polite">
        <span>{{ selected.label }}</span>
        <span>{{ format(selected.window[0]) }}–{{ format(selected.window[1]) }} ms</span>
      </div>
    </template>
    <Plot :points="drive" color="var(--ui-muted)" />
    <PlotRange v-for="(exposure, index) in windows" :key="exposure.label" v-model="exposure.window"
      :bounds="bounds(index)" :label="exposure.label" :handles="handles" :min-duration=".5" unit="milliseconds"
      :active="active === index" @activate="active = index" />
  </Chart>
</template>

<style scoped>
.summary {
  display: flex;
  gap: 8px;
  color: var(--ui-muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.summary span:last-child { min-inline-size: 14ch; text-align: end; color: var(--ui-text); }
</style>
