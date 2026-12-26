<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { CheckerReadout } from "@lib/checker-decoder";
import { checkerOutline } from "@lib/checker-transport";
import type { DecoderCellId } from "@lib/decoder-inspection";

const props = defineProps<{ readout: CheckerReadout; hovered: DecoderCellId | null }>();
const outline = computed(() => checkerOutline(props.readout));
const selected = computed(() => {
  const at = props.hovered;
  return at && props.readout.cells.find(cell => cell.row === at.row && cell.column === at.column);
});
</script>

<template>
  <g class="checker-spots" aria-label="Detected checker cells" transform="translate(.5 .5)" pointer-events="none">
    <path :d="outline" />
    <polygon v-if="selected" :points="selected.polygon.map(point => `${point.x},${point.y}`).join(' ')" />
  </g>
</template>

<style scoped lang="scss">
// Neighbors share their edges.
.checker-spots path {
  fill: none;
  stroke: #fff7;
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}
.checker-spots polygon { stroke: #ffcf4b; stroke-width: 2; fill: #ffcf4b28; vector-effect: non-scaling-stroke; }
</style>
