<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import type { CheckerPoint } from "@lib/checker-decoder";
import { decoderClick } from "./decoder-click";

const emit = defineEmits<{
  hover: [point: CheckerPoint | null];
  inspect: [point: CheckerPoint, event: MouseEvent];
}>();
const click = decoderClick();

function position(event: MouseEvent): CheckerPoint | null {
  const rect = event.currentTarget as SVGRectElement;
  const matrix = rect.getScreenCTM();
  if (!matrix) return null;
  const { x, y } = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function inspect(event: MouseEvent) {
  if (!click.accept(event)) return;
  const point = position(event);
  if (point) emit("inspect", point, event);
}
</script>

<template>
  <rect width="100%" height="100%" fill="transparent" pointer-events="all" class="inspect-target"
    @click.stop="inspect" @pointerdown="click.down" @pointerup="click.end" @pointercancel="click.cancel"
    @pointermove="event => { click.move(event); emit('hover', position(event)); }"
    @pointerleave="() => { click.cancel(); emit('hover', null); }" />
</template>

<style scoped>
.inspect-target { cursor: zoom-in; }
</style>
