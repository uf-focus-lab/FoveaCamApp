<script setup lang="ts">
import { computed, useId } from "vue";
import type { Point2d } from "core/Geometry";
import { polylinePath } from "./overlay";

const props = defineProps<{ corners: Point2d[]; color: string; stroke: number; active: boolean; faint?: boolean }>();
const patternId = useId();
const outline = computed(() => polylinePath(props.corners, true));
const spacing = computed(() => props.stroke * 7);
</script>

<template>
  <g v-if="outline" class="scan-zone" :class="{ active, faint }" aria-hidden="true" pointer-events="none">
    <defs>
      <pattern :id="patternId" patternUnits="userSpaceOnUse" :width="spacing" :height="spacing"
        viewBox="0 0 1 1">
        <path class="hatches" d="M -2 1 l 1 -1 M -1 1 l 1 -1 M 0 1 l 1 -1 M 1 1 l 1 -1"
          fill="none" :stroke="color" stroke-width="0.14" />
      </pattern>
    </defs>
    <path :d="outline" :fill="'url(#' + patternId + ')'" fill-opacity="0.4"
      :stroke="color" :stroke-width="stroke" stroke-linejoin="round" stroke-opacity="0.65" />
  </g>
</template>

<style scoped>
.scan-zone { opacity: 0.7; }
.scan-zone.active { opacity: 1; }
.scan-zone.faint { opacity: 0.35; }
.active .hatches { animation: hatch-march 1.2s linear infinite; }
@keyframes hatch-march { to { transform: translateX(1px); } }
@media (prefers-reduced-motion: reduce) {
  .active .hatches { animation: none; }
}
</style>
