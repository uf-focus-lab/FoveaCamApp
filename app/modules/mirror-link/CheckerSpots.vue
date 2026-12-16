<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import type { CheckerReadout } from "@lib/checker-decoder";
import type { DecoderCellId } from "@lib/decoder-inspection";

defineProps<{ readout: CheckerReadout; hovered: DecoderCellId | null }>();
</script>

<template>
  <g class="checker-spots" aria-label="Detected checker cells" transform="translate(.5 .5)" pointer-events="none">
    <polygon v-for="cell in readout.cells" :key="`${cell.row}:${cell.column}`"
      :class="{ selected: hovered?.row === cell.row && hovered.column === cell.column }"
      :points="cell.polygon.map(point => `${point.x},${point.y}`).join(' ')" />
  </g>
</template>

<style scoped lang="scss">
.checker-spots polygon {
  fill: none;
  stroke: #fff4;
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}
.checker-spots polygon.selected { stroke: #ffcf4b; stroke-width: 2; fill: #ffcf4b28; }
</style>
