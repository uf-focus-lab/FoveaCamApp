<script setup lang="ts">
import { computed } from "vue";
import { sampleRuns, useChart, type Sample } from "./chart";

const props = withDefaults(defineProps<{
  samples: readonly Sample[];
  color?: string;
  dashed?: boolean;
  /** Mark every sample, not only isolated ones. */
  dots?: boolean;
}>(), { color: "var(--ui-accent, var(--accent-bright))" });

const chart = useChart();
const runs = computed(() => sampleRuns(props.samples));
const path = computed(() => runs.value.filter((r) => r.length > 1)
  .map((r) => r.map(([x, y], i) => `${i ? "L" : "M"}${chart.x(x).toFixed(2)} ${chart.y(y).toFixed(2)}`).join("")).join(""));
const marks = computed(() => runs.value.flatMap((r) => (props.dots || r.length === 1 ? r : [])));
</script>

<template>
  <g class="ui-plot" :clip-path="chart.clipPath" :style="{ color }" aria-hidden="true">
    <path :d="path" :stroke-dasharray="dashed ? '3 3' : undefined" />
    <circle v-for="([x, y], i) in marks" :key="i" :cx="chart.x(x)" :cy="chart.y(y)" r="2.5" />
  </g>
</template>

<style scoped>
path { fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linejoin: round; stroke-linecap: round; }
circle { fill: currentColor; }
</style>
