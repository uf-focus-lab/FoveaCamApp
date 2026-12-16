<script setup lang="ts">
import { computed } from "vue";
import { useChart } from "./chart";

const props = withDefaults(defineProps<{ from: number; to: number; color?: string }>(),
  { color: "var(--ui-accent, var(--accent-bright))" });
const chart = useChart();
const band = computed(() => {
  const plot = chart.plot();
  const a = chart.x(props.from), b = chart.x(props.to);
  return { x: Math.min(a, b), width: Math.max(1, Math.abs(b - a)), y: plot.top, height: plot.height };
});
</script>

<template>
  <rect class="ui-plot-range" v-bind="band" :clip-path="chart.clipPath" :style="{ color }" aria-hidden="true" />
</template>

<style scoped>
.ui-plot-range { fill: currentColor; fill-opacity: .2; stroke: currentColor; stroke-opacity: .6; stroke-width: 1; }
</style>
