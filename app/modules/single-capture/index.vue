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
import { watch } from "vue";
import { useSession, usePipeView } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { liveview } from "./contract";
import NoCameras from "@src/components/NoCameras.vue";
import FrameView from "@src/components/FrameView.vue";

const session = useSession(liveview, "liveview");
const { state, telemetry } = session;
// Live view off the selected camera's native pipe.
const frame = usePipeView(() => (state.serial ? nodeId.convert(state.serial) : null));

watch(() => telemetry.ready, (ready) => { if (ready) void session.call("refresh", undefined); }, { immediate: true });
</script>

<template>
  <NoCameras v-if="!telemetry.cameras.length" class="none" :disabled="!telemetry.ready" @refresh="session.call('refresh', undefined)" />
  <div v-else class="content">
    <FrameView class="stream" title="Camera View" :feed="frame" theme="yellow" />
    <div class="controls">
      <label>
        Camera
        <select v-model="state.serial">
          <option value="">Select a Camera</option>
          <option v-for="c in telemetry.cameras" :key="c.serial" :value="c.serial">
            {{ c.vendor }} {{ c.model }} ({{ c.serial }})
          </option>
        </select>
      </label>
    </div>
  </div>
</template>

<style scoped lang="scss">
.none { margin: 20px; }
.content {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  width: 100%;
  height: 100%;
  --size: min(90vw, 120vh);
}
.stream {
  width: var(--size);
  height: calc(var(--size) * 3 / 4);
  margin: 2rem;
}
.controls {
  display: flex;
  flex-direction: row;
  justify-content: center;
  align-items: center;
  gap: 1em;

  select { font: inherit; }
}
</style>
