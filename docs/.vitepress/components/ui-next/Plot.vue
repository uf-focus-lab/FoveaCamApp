<script setup lang="ts">
import { computed } from 'vue';
import { useChart, type ChartPoint } from './chart';

const props = withDefaults(defineProps<{
  points: readonly ChartPoint[];
  color?: string;
  strokeWidth?: number;
  dashed?: boolean;
}>(), { color: 'var(--ui-accent)', strokeWidth: 1.5 });

const chart = useChart();
const path = computed(() => {
  const commands: string[] = [];
  let continuing = false;
  for (const [x, y] of props.points) {
    if (y === null || !Number.isFinite(x) || !Number.isFinite(y)) {
      continuing = false;
      continue;
    }
    commands.push(`${continuing ? 'L' : 'M'}${chart.mapX(x)} ${chart.mapY(y)}`);
    continuing = true;
  }
  return commands.join(' ');
});
</script>

<template>
  <path class="ui-plot" :d="path" :stroke="color" :stroke-width="strokeWidth"
    :clip-path="chart.clipPath"
    :stroke-dasharray="dashed ? '4 3' : undefined" fill="none" stroke-linejoin="round"
    stroke-linecap="round" vector-effect="non-scaling-stroke" aria-hidden="true" pointer-events="none" />
</template>
