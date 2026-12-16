<script setup lang="ts">
import { formatAngle } from "@lib/format";
import type { Point2d } from "core/Geometry";
defineProps<{ drift: Point2d | null }>();
</script>

<template>
  <div class="drift">
    <span class="name"><slot /></span>
    <span>X {{ formatAngle(drift?.x) }}</span>
    <span>Y {{ formatAngle(drift?.y) }}</span>
  </div>
</template>

<style scoped>
.drift {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 10ch 10ch;
  gap: 1ch;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.drift > :not(.name) { text-align: right; }
.name { color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; }
</style>
