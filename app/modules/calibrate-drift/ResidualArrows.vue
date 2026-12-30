<!-- How far each match lies from the model over the wide view: before the solve (muted) and after it,
     with a bar for their length.
     spec: docs/spec/application/calibration.md#self-calibration-strip -->
<script setup lang="ts">
import { computed } from "vue";
import { EYES } from "@lib/eyes";
import { THEME } from "@lib/camera-config";
import type { ResidualArrow } from "./contract";
import { arrowPath, arrowScale, SCALE_BAR } from "./self-calibrate-view";

const props = defineProps<{ residuals: readonly ResidualArrow[] }>();
const scale = computed(() => arrowScale(props.residuals));
const inliers = computed(() => props.residuals.filter(r => r.inlier));
const before = computed(() => arrowPath(inliers.value, "before", scale.value));
const after = computed(() => EYES.map(eye => ({ eye, d: arrowPath(inliers.value.filter(r => r.eye === eye), "after", scale.value) })));
const outliers = computed(() => props.residuals.filter(r => !r.inlier));
</script>

<template>
  <g v-if="residuals.length" class="residuals">
    <path class="before" :d="before" />
    <path v-for="{ eye, d } in after" :key="eye" class="after" :style="{ stroke: THEME[eye] }" :d="d" />
    <circle v-for="{ at }, i in outliers" :key="i" class="outlier" :cx="at.x" :cy="at.y" r="5" />
    <path class="bar" :d="`M24 1044v16h${SCALE_BAR}v-16`" />
    <text x="144" y="1060" font-size="36">{{ SCALE_BAR / scale }} px</text>
  </g>
</template>

<style scoped>
.residuals { pointer-events: none; fill: none; stroke-linecap: round; }
.residuals > * { vector-effect: non-scaling-stroke; }
.before { stroke: var(--text-dim); stroke-width: 1px; opacity: .8; }
.after { stroke-width: 2.5px; }
.residuals > .bar { stroke: var(--text-bright); stroke-width: 1.5px; }
.residuals > text { font-family: var(--font-mono); fill: var(--text-bright); stroke: var(--bg-canvas); stroke-width: 3px; paint-order: stroke; }
.outlier { stroke: var(--danger-text); stroke-width: 1px; }
</style>
