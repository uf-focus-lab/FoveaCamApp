<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- What the capture mode does now, under its choice; where an exposure holds it back, a press leads to it. -->
<script setup lang="ts">
import StateGlyph from "./StateGlyph.vue";
import type { TriggerStatus } from "./trigger-status";

defineProps<{ status: TriggerStatus }>();
const emit = defineEmits<{ exposure: [] }>();
</script>

<template>
  <component :is="status.exposure ? 'button' : 'div'" :type="status.exposure ? 'button' : undefined" class="text-status trigger-line" :class="status.state"
    :title="status.exposure ? `${status.title}\nClick to set` : status.title" @click="status.exposure && emit('exposure')">
    <StateGlyph :state="status.state" :title="status.title" />{{ status.text }}
  </component>
</template>

<style scoped>
.trigger-line { display: flex; align-items: center; gap: var(--sp-4); block-size: var(--h-control); padding: 0; border: 0; background: none; font-family: inherit; white-space: nowrap; }
button.trigger-line { cursor: pointer; }
button.trigger-line:hover { text-decoration: underline; }
.warning { color: var(--warn); }
.fault { color: var(--danger-text); }
</style>
