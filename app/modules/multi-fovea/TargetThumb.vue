<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { shallowRef, watch } from "vue";
import type { Rect } from "core/Geometry";
import type { Mat } from "core/Vision";
import { payloadToMat, type StreamPayload } from "@lib/orchestrator/client";
import FrameView from "@src/components/FrameView.vue";
import { centeredBox, centerOf, cropWide } from "./rolling-view";

const props = defineProps<{ payload?: StreamPayload | null; box: Rect | null }>();
const image = shallowRef<Mat<Uint8Array> | null>(null);
let last = 0;
watch([() => props.payload, () => props.box], ([payload, box], [previous, previousBox]) => {
  const now = performance.now();
  if (previous && payload && payload !== previous && box === previousBox && now - last < 100) return;
  const mat = payload && payloadToMat(payload);
  if (!mat || !box) return void (image.value = null);
  const frame = { width: mat.shape[1], height: mat.shape[0] };
  const scale = Math.min(Math.ceil(Math.max(box.width / 4, box.height / 3, 12)),
    Math.floor(frame.width / 4), Math.floor(frame.height / 3));
  if (!scale) return void (image.value = null);
  image.value = cropWide(mat, centeredBox(centerOf(box), { width: scale * 4, height: scale * 3 }, frame));
  last = now;
}, { immediate: true });
</script>
<template>
  <FrameView v-if="image" class="thumb" :mat="image" :fullscreen="false" :overlay="false" />
  <div v-else class="thumb" />
</template>
<style scoped>
.thumb { position: absolute; inset: 0; margin: 0 !important; background: var(--bg-canvas);
  pointer-events: none; overflow: hidden; }
</style>
