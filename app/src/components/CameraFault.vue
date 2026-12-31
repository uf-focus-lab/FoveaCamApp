<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import type { Role } from "@lib/camera-config";
import StateGlyph from "@src/components/StateGlyph.vue";
import { streamFaultLines, type StreamFaults } from "@lib/orchestrator/stream-faults";

const REASON = "stopped sending pictures";
const props = defineProps<{ role: Role; faults: StreamFaults }>();
</script>

<template>
  <div v-if="props.faults[props.role]" class="camera-fault">
    <StateGlyph state="fault" :size="40" :title="streamFaultLines({ [props.role]: props.faults[props.role] })[0].title" />
    <span class="reason">{{ REASON }}</span>
  </div>
</template>

<style scoped>
/* Covers a frozen last frame to its rounded edge, and FrameView's empty text (z-index 10). */
.camera-fault { position: absolute; inset: -1px; z-index: 11; display: grid; align-content: center; justify-items: center; padding: var(--sp-4); gap: var(--sp-4); background: var(--bg-canvas); }
.reason { color: var(--text-strong); font-size: var(--fs-body); text-align: center; }
</style>
