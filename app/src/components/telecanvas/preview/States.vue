<!-- The calibration target's readout in every state, without a display: `node scripts/preview-target-display.mjs`. -->
<script setup lang="ts">
import { ref } from "vue";
import "@src/ui/native-controls.css";
import TargetReadout from "../TargetReadout.vue";
import { STATES } from "./states";

const width = ref(480);
</script>

<template>
  <main class="ui-controls native-controls">
    <input v-model.number="width" type="range" min="400" max="720" aria-label="Column width" />
    <article v-for="(state, name) in STATES" :key="name" :style="{ inlineSize: width + 'px' }">
      <h2>{{ name }}</h2>
      <TargetReadout v-bind="state" />
    </article>
  </main>
</template>

<style scoped>
main { display: flex; flex-wrap: wrap; align-items: start; gap: 24px; padding: 16px; color: var(--text); }
main > input { inline-size: 100%; }
h2 { font-size: 13px; margin-block-end: 6px; }
</style>
