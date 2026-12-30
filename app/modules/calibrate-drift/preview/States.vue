<!-- The self-calibration strip and its residuals in every state, without a rig: `node scripts/preview-self-calibration.mjs`. -->
<script setup lang="ts">
import { ref } from "vue";
import type { Session } from "@lib/orchestrator/client";
import type { CalibrateDriftContract } from "../contract";
import ResidualArrows from "../ResidualArrows.vue";
import SelfCalibrateStrip from "../SelfCalibrateStrip.vue";
import { SAVED, STATES } from "./states";

const width = ref(440);
const sessionOf = (selfCalibration: object) => ({
  telemetry: { ready: true, mirror: {}, field: 0.24, motion_status: null, saved: SAVED, selfCalibration },
  call: async () => {},
}) as unknown as Session<CalibrateDriftContract>;
</script>

<template>
  <main>
    <input v-model.number="width" type="range" min="280" max="640" aria-label="Column width" />
    <article v-for="(state, name) in STATES" :key="name" :style="{ inlineSize: width + 'px' }">
      <h2>{{ name }}</h2>
      <svg viewBox="0 0 1440 1080"><rect width="1440" height="1080" /><ResidualArrows :residuals="state.residuals" /></svg>
      <SelfCalibrateStrip :session="sessionOf(state)" />
    </article>
  </main>
</template>

<style scoped>
main { display: flex; flex-wrap: wrap; align-items: start; gap: var(--sp-12); padding: var(--sp-8); block-size: 100%; overflow: auto; color: var(--text); }
main > input { inline-size: 100%; }
h2 { font-size: var(--fs-title); margin-block-end: var(--sp-6); }
svg { display: block; inline-size: 100%; }
rect { fill: var(--bg-panel-alt); }
</style>
