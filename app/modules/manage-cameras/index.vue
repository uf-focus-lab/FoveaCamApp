<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  manage-cameras, migrated to the orchestrator. The orchestrator owns the
  cameras; this shell binds the `manage-cameras` session and renders a thin
  CameraConfig per discovered camera. No `core`/hardware access in the renderer.
-->
<script setup lang="ts">
import { computed, watch } from "vue";
import { useSession } from "@lib/orchestrator/client";
import { manageCameras } from "./contract";
import CameraConfig from "./CameraConfig.vue";
import NoCameras from "@src/components/NoCameras.vue";

const session = useSession(manageCameras, "manage-cameras");

// Fovea Pair link: while cameras hold roles L and R, their columns
// collapse to readouts and one shared "Fovea Pair" panel edits both.
const pair = computed(() => session.telemetry.pair);
const variantFor = (serial: string) =>
  pair.value && (serial === pair.value.left || serial === pair.value.right)
    ? "linked"
    : "single";

const cameras = computed(() => {
  const list = [...session.telemetry.list];
  if (!pair.value) return list;
  const rank = (serial: string) => serial === pair.value?.left ? 0 : serial === pair.value?.right ? 1 : 2;
  return list.sort((a, b) => rank(a.serial) - rank(b.serial));
});
watch(() => session.telemetry.ready, (ready) => { if (ready) void session.call("refresh", undefined); }, { immediate: true });
</script>

<template>
  <main class="camera-workspace" :class="{ paired: pair }">
    <CameraConfig v-if="pair" variant="pair" :session="session" />
    <div v-if="cameras.length" class="cameras">
      <CameraConfig v-for="cam in cameras" :key="cam.serial" :serial="cam.serial"
        :variant="variantFor(cam.serial)" :session="session" />
    </div>
    <NoCameras v-else :disabled="!session.telemetry.ready" @refresh="session.call('refresh', undefined)" />
  </main>
</template>

<style scoped>
/* As wide as the page allows, and no higher than the rows below leave: a caption and six rows of 24. */
.camera-workspace {
  --strip: 0px;
  --beside: calc(2 * var(--sp-8) + var(--h-caption) + var(--sp-4) + 6 * (var(--h-control) + var(--sp-2)));
  --tile: max(calc(var(--w-slider) + 2 * var(--sp-8)), min((100vw - 4 * var(--sp-8)) / 3, (var(--page-height) - var(--strip) - var(--beside)) * 4 / 3));
}
.paired { --strip: calc(2 * var(--sp-8) + var(--h-caption) + var(--sp-2) + var(--h-control) + 1px); }
.cameras {
  display: grid;
  grid-template-columns: repeat(3, var(--tile));
  gap: var(--sp-8);
  align-items: start;
  padding: var(--sp-8);
}
/* With height to spare the wide camera is as high as the window, and the pair, whose rows are read-outs, over each other
   beside it. */
@media (height >= 1100px) and (max-aspect-ratio: 19/10) {
  .paired .cameras:has(> :nth-child(3):last-child) {
    --high: calc(var(--page-height) - var(--strip) - 2 * var(--sp-8));
    --rows: calc(var(--h-caption) + var(--sp-4) + 4 * (var(--h-control) + var(--sp-2)));
    --side: max(calc(var(--w-slider) + 2 * var(--sp-8)), min((var(--high) / 2 - var(--rows) - var(--sp-4)) * 4 / 3, 100vw / 3));
    grid-template-columns: min(100vw - 3 * var(--sp-8) - var(--side), (var(--high) - var(--rows) - 2 * var(--h-control)) * 4 / 3) var(--side);
  }
  .paired .cameras > :nth-child(3):last-child { grid-area: 1 / 1 / span 2; }
}
</style>
