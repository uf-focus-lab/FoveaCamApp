<!-- The TeleCanvas settings in every state, without a display: `node scripts/preview-telecanvas.mjs`. -->
<script setup lang="ts">
import { ref } from "vue";
import "@src/ui/native-controls.css";
import CanvasReadout from "../CanvasReadout.vue";
import { STATES } from "./states";

const width = ref(Number(new URLSearchParams(location.search).get("width")) || 640);
</script>

<template>
  <main class="ui-controls native-controls">
    <input v-model.number="width" type="range" min="480" max="900" aria-label="Column width" />
    <article v-for="(state, name) in STATES" :key="name" :style="{ inlineSize: width + 'px' }">
      <h2>{{ name }}</h2>
      <CanvasReadout v-bind="state" />
    </article>
  </main>
</template>

<style scoped>
main { display: flex; flex-wrap: wrap; align-items: start; gap: var(--sp-12); padding: var(--sp-12); color: var(--text); background: var(--bg-app); }
main > input { inline-size: 100%; }
h2 { font-size: var(--fs-title); margin-block-end: var(--sp-6); }
</style>
