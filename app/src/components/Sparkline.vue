<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Lines over the last minute, oldest first, on one scale from zero to their own greatest value; the slot is the read-out. -->
<script setup lang="ts">
import { computed } from "vue";

const props = defineProps<{ label: string; lines: readonly { values: readonly number[]; color: string }[] }>();
const top = computed(() => Math.max(1e-6, ...props.lines.flatMap(({ values }) => values)));
const points = (values: readonly number[]) => values.map((v, i) => `${i / Math.max(1, values.length - 1)},${1 - Math.max(0, v) / top.value}`).join(" ");
</script>

<template>
  <figure class="sparkline">
    <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
      <polyline v-for="({ values, color }, i) in lines" :key="i" :points="points(values)" :stroke="color" />
    </svg>
    <figcaption><span>{{ label }}</span><span><slot /></span></figcaption>
  </figure>
</template>

<style scoped>
.sparkline { position: relative; min-inline-size: 0; block-size: calc(2 * var(--h-row)); margin: 0; border-radius: var(--radius); background: var(--bg-chrome); }
svg { position: absolute; inset: var(--sp-2) 0; inline-size: 100%; block-size: calc(100% - 2 * var(--sp-2)); overflow: visible; }
polyline { fill: none; stroke-width: 1.5px; vector-effect: non-scaling-stroke; }
figcaption {
  position: relative;
  display: flex;
  justify-content: space-between;
  gap: var(--sp-8);
  color: var(--text-muted);
  font-size: var(--fs-label);
  font-variant-numeric: tabular-nums;
  line-height: var(--h-row);
  white-space: nowrap;
}
/* A plate: no line runs through the words. */
figcaption > span { block-size: var(--h-row); padding-inline: var(--sp-4); border-radius: var(--radius); background: var(--bg-chrome); }
figcaption > span:last-child { color: var(--text); }
</style>
