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
import { computed, onMounted } from "vue";
import { useSession } from "@lib/orchestrator/client";
import { manageCameras } from "./contract";
import CameraConfig from "./CameraConfig.vue";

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
onMounted(() => session.call("refresh", undefined));
</script>

<template>
  <main class="camera-workspace">
    <p v-if="session.telemetry.pair_blocked" class="pair-blocked" role="status">
      {{ session.telemetry.pair_blocked }}
    </p>
    <CameraConfig v-if="pair" variant="pair" :session="session" />
    <div v-if="cameras.length" class="cameras">
      <CameraConfig v-for="cam in cameras" :key="cam.serial" :serial="cam.serial"
        :variant="variantFor(cam.serial)" :session="session" />
    </div>
    <section v-else class="empty-state" role="status">
      <h2>No cameras connected</h2>
      <p>Connect a camera, then refresh to discover it.</p>
      <button @click="session.call('refresh', undefined)">Refresh cameras</button>
    </section>
  </main>
</template>

<style scoped lang="scss">
.camera-workspace { box-sizing: border-box; width: 100%; max-width: 1600px; margin: 0 auto; padding: 20px; display: grid; gap: 20px; }
.cameras { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 20px; align-items: start; }
.pair-blocked { margin: 0; padding: 12px; border: 1px solid var(--warn); border-radius: 6px; color: var(--warn); }
.empty-state { padding: 48px 20px; text-align: center; border: 1px solid var(--tint-3); border-radius: 8px; h2 { font-size: 1.1em; } button { font: inherit; padding: 8px 14px; cursor: pointer; } }
@media (max-width: 1050px) { .cameras { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 650px) { .camera-workspace { padding: 12px; gap: 14px; } .cameras { grid-template-columns: minmax(0, 1fr); gap: 14px; } }
</style>
