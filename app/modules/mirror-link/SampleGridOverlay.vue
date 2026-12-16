<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, useId } from "vue";
import type { ChipGridReadout } from "@lib/chip-grid";
import { chipGridCellFootprint, chipGridOverlayPaths } from "@lib/chip-grid-geometry";
const props = defineProps<{
  readout: ChipGridReadout | null | undefined;
  showGrid: boolean;
  hovered: { row: number; column: number } | null;
  color: string;
}>();
const overlayId = useId();
const outsideClipId = `sample-grid-outside-${overlayId}`;
const viewportClipId = `sample-grid-viewport-${overlayId}`;
const pathData = (points: { x: number; y: number }[]) => points.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join("");
const gridPath = computed(() => props.showGrid && props.readout ? chipGridOverlayPaths(props.readout).map(pathData).join("") : "");
const footprint = computed(() => props.readout && props.hovered ? chipGridCellFootprint(props.readout, props.hovered.row, props.hovered.column) : null);
const footprintPath = computed(() => footprint.value?.length ? `${pathData(footprint.value)}Z` : "");
const outsidePath = computed(() => {
  const geometry = props.readout?.geometry;
  return geometry && footprintPath.value ? `M0,0H${geometry.width}V${geometry.height}H0Z${footprintPath.value}` : "";
});
</script>
<template>
  <g class="sample-grid" pointer-events="none" aria-label="Latest decoded sample geometry">
    <title>Latest decoded sample geometry; live image may be newer</title>
    <clipPath v-if="readout?.geometry" :id="viewportClipId" clipPathUnits="userSpaceOnUse">
      <rect x="0" y="0" :width="readout.geometry.width" :height="readout.geometry.height" />
    </clipPath>
    <clipPath v-if="outsidePath" :id="outsideClipId" clipPathUnits="userSpaceOnUse">
      <path :d="outsidePath" clip-rule="evenodd" />
    </clipPath>
    <g :clip-path="readout?.geometry ? `url(#${viewportClipId})` : undefined">
      <path v-if="gridPath" :d="gridPath" :stroke="color" fill="none" stroke-width="1" opacity=".38" vector-effect="non-scaling-stroke" stroke-linejoin="round" class="grid" />
      <path v-if="footprintPath" :d="footprintPath" :clip-path="`url(#${outsideClipId})`" fill="none" stroke="#ffce00" stroke-width="6" vector-effect="non-scaling-stroke" stroke-linejoin="round" class="selected-cell" />
    </g>
  </g>
</template>
