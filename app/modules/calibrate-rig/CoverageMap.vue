<!-- How often each part of a camera's field was seen: a grid that fills up. -->
<script setup lang="ts">
import { computed } from "vue";
import { cellLevels } from "./view";

const props = defineProps<{ counts: readonly number[] | null; cols: number; rows: number; enough: number; color: string; title: string }>();
const levels = computed(() => cellLevels(props.counts ?? [], props.enough));
const covered = computed(() => `${levels.value.filter(Boolean).length}/${props.cols * props.rows}`);
</script>

<template>
  <svg class="coverage-map" :viewBox="`0 0 ${cols} ${rows}`" role="img" :aria-label="`${title}: ${covered}`">
    <title>{{ title }} · {{ covered }}</title>
    <rect class="field" :width="cols" :height="rows" />
    <template v-for="(level, i) in levels" :key="i">
      <rect v-if="level" :x="(i % cols) + .06" :y="Math.floor(i / cols) + .06" width=".88" height=".88" :fill="color" :opacity="level" />
    </template>
  </svg>
</template>

<style scoped>
.coverage-map { display: block; block-size: calc(4 * var(--h-table-row)); flex: none; outline: 1px solid var(--border-strong); }
.field { fill: var(--bg-canvas); }
</style>
