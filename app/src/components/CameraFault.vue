<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import type { Role } from "@lib/camera-config";
import StateGlyph from "@src/components/StateGlyph.vue";
import { streamFaultLines, type StreamFaults } from "@lib/orchestrator/stream-faults";

const props = defineProps<{ role: Role; faults: StreamFaults }>();
</script>

<template>
  <div v-if="props.faults[props.role]" class="camera-fault">
    <StateGlyph state="fault" :size="40" :title="streamFaultLines({ [props.role]: props.faults[props.role] })[0].title" />
  </div>
</template>

<style scoped>
/* Covers a frozen last frame to its rounded edge, and FrameView's empty text (z-index 10). */
.camera-fault { position: absolute; inset: -1px; z-index: 11; display: grid; place-items: center; background: var(--bg-canvas); }
</style>
