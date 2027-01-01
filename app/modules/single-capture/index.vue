<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Single-capture — a thin client over the `liveview` session: pick a camera, the
  orchestrator opens it and streams frames here. No core/hardware in the renderer.
-->
<script setup lang="ts">
import { computed, inject, watch } from "vue";
import { useSession, usePipeView } from "@lib/orchestrator/client";
import { partNumber } from "@lib/camera-config";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { liveview } from "./contract";
import NoCameras from "@src/components/NoCameras.vue";
import { CAMERA_ROWS } from "@src/components/tile-menu";
import FrameView from "@src/components/FrameView.vue";
import UiSelect from "@src/ui/UiSelect.vue";
import "@src/ui/native-controls.css";

const session = useSession(liveview, "liveview");
const { state, telemetry } = session;
const cameraRows = inject(CAMERA_ROWS, null);
const cameras = computed(() => [{ value: "", label: "Select a Camera", title: undefined },
  ...telemetry.cameras.map((c) => ({ value: c.serial, label: `${c.serial} · ${partNumber(c.model)}`, title: `${c.vendor} ${c.model}` }))]);
// Live view off the selected camera's native pipe.
const frame = usePipeView(() => (state.serial ? nodeId.convert(state.serial) : null));

watch(() => telemetry.ready, (ready) => { if (ready) void session.call("refresh", undefined); }, { immediate: true });
</script>

<template>
  <NoCameras v-if="!telemetry.cameras.length" :disabled="!telemetry.ready" @refresh="session.call('refresh', undefined)" />
  <div v-else class="content">
    <FrameView class="stream" title="Camera View" :feed="frame" theme="yellow" :values="false" />
    <section class="camera ui-controls native-controls" aria-label="Camera">
      <span class="caption">Camera</span>
      <UiSelect v-model="state.serial" class="chosen" label="Camera" :title="cameras.find(({ value }) => value === state.serial)?.title" :options="cameras" />
      <div class="values"><component :is="cameraRows" v-if="state.serial && cameraRows" :key="state.serial" :serial="state.serial" /></div>
    </section>
  </div>
</template>

<style scoped>
/* The picture from the page's margin, its camera under it or, in a wide window, beside it. */
.content {
  --beneath: calc(var(--h-control) + var(--sp-4));
  display: grid;
  grid-template-columns: max-content;
  justify-content: center;
  gap: var(--sp-4) var(--sp-8);
  padding: var(--sp-8);
}
.stream {
  inline-size: min(100vw - 2 * var(--sp-8) - var(--side, 0px), (var(--page-height) - 2 * var(--sp-8) - var(--h-caption) - var(--beneath)) * 4 / 3);
  aspect-ratio: 4 / 3;
}
.camera { display: flex; align-items: center; gap: var(--sp-8); min-inline-size: 0; }
.caption { flex: none; block-size: var(--h-caption); color: var(--text-muted); font-size: var(--fs-body); line-height: var(--h-caption); }
.chosen { flex: 0 1 var(--w-slider); min-inline-size: var(--w-slider-min); }
.values { flex: 100 1 58ch; min-inline-size: 0; display: flex; gap: var(--sp-8); }
.values > :deep(.value-row) { flex: 1 1 0; min-inline-size: 0; }
/* A slider keeps its least width: over a narrow picture the camera stands in the caption, and the row under it is the values'. */
@media (width < 900px) and (max-aspect-ratio: 3/2) {
  .content { position: relative; }
  .camera { display: contents; }
  .caption { display: none; }
  .chosen { grid-area: 1 / 1; position: absolute; inset: 0 auto auto var(--w-label); margin-inline-start: var(--sp-4); inline-size: var(--w-slider); block-size: var(--h-caption); }
}
@media (min-aspect-ratio: 3/2) {
  .content { --beneath: 0px; --side: calc(var(--w-slider) + var(--sp-8)); grid-template-columns: max-content minmax(0, 1fr); }
  .camera, .values { flex-direction: column; align-items: stretch; gap: var(--sp-2); }
  .camera > * { flex: none; }
  .caption { margin-block-end: calc(-1 * var(--sp-2)); }
  .values, .values > :deep(.value-row) { flex: none; }
}
</style>
