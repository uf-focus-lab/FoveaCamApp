<script setup lang="ts">
import { formatAngle } from "@lib/format";
import type { Point2d } from "core/Geometry";
import UiRow from "@src/ui/UiRow.vue";
defineProps<{ label: string; drift: Point2d | null; title?: string }>();
</script>

<template>
  <UiRow :label="label" :title="title">
    <template #value><span class="axis">X {{ formatAngle(drift?.x) }}</span><span class="axis">Y {{ formatAngle(drift?.y) }}</span></template>
  </UiRow>
</template>

<style scoped>
.axis { display: inline-block; inline-size: 11ch; }
</style>
