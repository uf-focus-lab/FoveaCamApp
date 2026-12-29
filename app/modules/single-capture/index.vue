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
import { computed, watch } from "vue";
import { useSession, usePipeView } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { liveview } from "./contract";
import NoCameras from "@src/components/NoCameras.vue";
import FrameView from "@src/components/FrameView.vue";
import UiSelect from "@src/ui/UiSelect.vue";
import "@src/ui/native-controls.css";

const session = useSession(liveview, "liveview");
const { state, telemetry } = session;
const cameras = computed(() => [{ value: "", label: "Select a Camera" },
  ...telemetry.cameras.map((c) => ({ value: c.serial, label: `${c.vendor} ${c.model} (${c.serial})` }))]);
// Live view off the selected camera's native pipe.
const frame = usePipeView(() => (state.serial ? nodeId.convert(state.serial) : null));

watch(() => telemetry.ready, (ready) => { if (ready) void session.call("refresh", undefined); }, { immediate: true });
</script>

<template>
  <NoCameras v-if="!telemetry.cameras.length" class="none" :disabled="!telemetry.ready" @refresh="session.call('refresh', undefined)" />
  <div v-else class="content">
    <FrameView class="stream" title="Camera View" :feed="frame" theme="yellow" />
    <div class="controls ui-controls native-controls">
      <label>
        Camera
        <UiSelect v-model="state.serial" label="Camera" :options="cameras" />
      </label>
    </div>
  </div>
</template>

<style scoped lang="scss">
.none { margin: 20px; }
.content {
  display: grid;
  grid-template-rows: auto auto;
  align-content: start;
  justify-items: center;
  gap: 12px;
  width: 100%;
  padding: 0 1rem;
}
.stream {
  // What stands besides the picture: its title, the gap, the controls and a margin.
  width: min(100%, (var(--page-height, 100vh) - 100px) * 4 / 3);
  aspect-ratio: 4 / 3;
}
.controls {
  display: flex;
  flex-direction: row;
  justify-content: center;
  align-items: center;
  gap: 1em;
  label { display: flex; align-items: center; gap: 1ch; }
}
</style>
