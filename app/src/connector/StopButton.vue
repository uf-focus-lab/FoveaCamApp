<!-- A running call: a square that stops it, in a dotted ring until it is acknowledged, then in a spinner. -->
<script setup lang="ts">
import { ref } from "vue";
import type { Operation } from "@lib/connector/types";
import { stoppable } from "./model";

const props = defineProps<{ operation: Operation }>();
const stopping = ref(false);
async function stop() {
  stopping.value = true;
  // It rejects when the call ended meanwhile; the log then shows how.
  await window.foveaBridge.cancelConnectorOperation(props.operation.seq).catch(() => {});
}
</script>

<template>
  <button v-if="stoppable(operation)" type="button" class="stop" :disabled="stopping" :title="`Stop ${operation.command}`" :aria-label="`Stop ${operation.command}`"
    @click.stop="stop"><span class="ring" :class="{ sent: operation.status === 'sent' }"></span><span class="square"></span></button>
</template>

<style scoped>
.stop {
  display: grid; place-items: center; inline-size: var(--h-caption); block-size: var(--h-caption); margin: 0; padding: 0; border: 0; border-radius: var(--radius);
  background: none; color: var(--text); cursor: pointer;
}
.stop > * { grid-area: 1 / 1; box-sizing: border-box; }
.ring { inline-size: 16px; block-size: 16px; border: 1.5px solid var(--text-muted); border-right-color: transparent; border-radius: 50%; animation: spin .7s linear infinite; }
.ring.sent { border: 1.5px dotted var(--text-muted); animation: none; }
.square { inline-size: 6px; block-size: 6px; background: currentColor; }
.stop:hover:not(:disabled) { background: var(--ui-hover); color: var(--danger-text); }
.stop:focus-visible { outline: 2px solid var(--ui-focus); }
.stop:disabled { cursor: progress; }
.stop:disabled .square { opacity: .3; }
@keyframes spin { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { .ring { animation: none; } }
</style>
