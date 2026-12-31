<script setup lang="ts">
import { computed, useTemplateRef, watch } from "vue";
import "@src/ui/native-controls.css";
import StateGlyph from "@src/components/StateGlyph.vue";
import { plugGlyph } from "./model";
import PlugIcon from "./PlugIcon.vue";
import { useConnectorState } from "./use-connector";

const state = useConnectorState();
const glyph = computed(() => plugGlyph(state.value));
/** The window opens under the plug. */
function openWindow(event: MouseEvent) {
  const { left, width, bottom } = (event.currentTarget as HTMLElement).getBoundingClientRect();
  window.foveaBridge.openConnectorWindow({ x: left + width / 2, y: bottom });
}
const icon = useTemplateRef<HTMLElement>("icon");

const PULSE_MS = 260;
/** Steady traffic beats once a second instead of throbbing. */
const PULSE_GAP_MS = 1000;
const stillness = matchMedia("(prefers-reduced-motion: reduce)");
let lastPulse = -Infinity;
watch(() => state.value.lastTrafficAt, (at) => {
  if (!at || stillness.matches || performance.now() - lastPulse < PULSE_GAP_MS) return;
  lastPulse = performance.now();
  icon.value?.animate([{ transform: "scale(1.35)" }, { transform: "none" }], { duration: PULSE_MS, easing: "ease-out" });
});
</script>

<template>
  <span class="connector-item ui-controls native-controls">
    <button type="button" class="connector-button" :class="[state.activity, glyph.mark, { exposed: glyph.lan || glyph.code }]"
      :title="glyph.title" :aria-label="glyph.title" @click="openWindow">
      <span ref="icon" class="icon"><PlugIcon :plug="glyph.plug" /></span>
      <span v-if="glyph.mark === 'count'" class="mark">{{ state.peers.length }}</span>
      <span v-else-if="glyph.mark === 'fault'" class="mark">!</span>
      <span v-else-if="glyph.mark === 'dot'" class="mark bare"></span>
      <StateGlyph v-if="glyph.lan && glyph.mark !== 'count'" class="exposure lan" state="warning" :size="10" aria-hidden="true" />
      <StateGlyph v-if="glyph.code && glyph.mark !== 'count'" class="exposure code" state="warning" icon="code" :size="10" aria-hidden="true" />
    </button>
  </span>
</template>

<style scoped>
.connector-item { display: inline-flex; font-size: var(--fs-body); -webkit-app-region: no-drag; }
.connector-button {
  position: relative; display: inline-grid; place-items: center; inline-size: var(--h-control); block-size: var(--h-control);
  margin: 0; padding: 0; border: 0; border-radius: var(--radius); background: none; color: var(--text); font: inherit; cursor: pointer;
}
.connector-button:hover { background: var(--tint-2); }
.connector-button:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: 1px; }
.connector-button.active { color: var(--accent-bright); }
.connector-button.exposed { color: var(--warn); }
.connector-button.fault { color: var(--danger-text); }
.icon { display: grid; }
.mark {
  position: absolute; inset: -1px calc(-1 * var(--sp-4)) auto auto; min-inline-size: 12px; box-sizing: border-box; padding: 0 var(--sp-2); border-radius: var(--radius);
  background: var(--accent-count); color: white; font: var(--fw-strong) var(--fs-label)/1.2 var(--ui-mono); text-align: center; pointer-events: none;
}
.fault .mark { background: var(--danger); }
.mark.bare { inset: 1px 0 auto auto; min-inline-size: 7px; block-size: 7px; padding: 0; outline: 1.5px solid var(--bg-chrome); }
.exposure { position: absolute; inset-block-end: 0; border-radius: var(--radius); background: var(--bg-chrome); pointer-events: none; }
.exposure.lan { inset-inline-end: calc(-1 * var(--sp-2)); }
.exposure.code { inset-inline-start: calc(-1 * var(--sp-2)); }
</style>
