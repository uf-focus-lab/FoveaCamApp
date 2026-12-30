<!-- One state of the calibration run's window without a rig, at the size of the page: `node scripts/preview-calibrate-rig.mjs`; #name chooses it. -->
<script setup lang="ts">
import "./no-bridge";
import { computed, nextTick, ref, watch } from "vue";
import { makeMat } from "@lib/mat";
import { pagePicture } from "@lib/surface/page-picture";
import RigPanel from "../RigPanel.vue";
import { motionOf, STATES } from "./states";

const names = Object.keys(STATES);
const named = () => { const name = decodeURIComponent(location.hash.slice(1)); return names.includes(name) ? name : names[0]!; };
const name = ref(named());
window.addEventListener("hashchange", () => { name.value = named(); });
const state = computed(() => STATES[name.value]!);
const placements = ref(0);
watch(state, async ({ press }) => {
  await nextTick();
  if (press) Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === press)?.click();
}, { immediate: true });

/** A dim, even picture. */
const picture = (level: number) => {
  const mat = makeMat(new Uint8Array(1440 * 1080).fill(level), [1080, 1440], 1);
  return pagePicture(() => mat);
};
const L = picture(46), C = picture(38), R = picture(46);
const streams = computed(() => ({ L: L.value, C: C.value, R: R.value }));
</script>

<template>
  <main>
    <nav><select v-model="name" aria-label="State"><option v-for="one in names" :key="one">{{ one }}</option></select></nav>
    <RigPanel :key="name" v-model:placements="placements" :telemetry="{ ...state, motion_status: motionOf(state) }" :streams="streams" :display="state.canvas"
      :refused="state.refused" :pending="null" :pending-writes="state.pendingWrites" />
  </main>
</template>

<style scoped>
main { block-size: 100vh; display: grid; grid-template-rows: var(--h-control) minmax(0, 1fr); background: var(--bg-app); }
nav { display: grid; place-items: center; background: var(--bg-chrome); }
select { background: transparent; color: var(--text-muted); border: 0; }
</style>
