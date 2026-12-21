<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import { TOUR_JUMP_MAX_MS, TOUR_QUALITY } from "./planner/jumps";

const props = defineProps<{ hops?: Record<string, { jumpUs: number; strayRad: number }>; running: boolean }>();
const jumpMs = defineModel<number>("jumpMs", { required: true });
const quality = defineModel<number>("quality", { required: true });

const jump = computed({
  get: () => jumpMs.value > 0 ? jumpMs.value : null,
  set: (v: number | string | null) => { jumpMs.value = typeof v === "number" && v > 0 ? v : 0; },
});
const latest = computed(() => {
  const hops = props.running ? Object.values(props.hops ?? {}) : [];
  if (!hops.length) return null;
  return {
    jumpMs: hops.reduce((s, h) => s + h.jumpUs, 0) / hops.length / 1000,
    strayDeg: Math.max(...hops.map(h => h.strayRad)) * 180 / Math.PI,
  };
});
</script>

<template>
  <div class="tour-jump">
    <label title="Time from one window to the next; empty is auto, shorter leaves more ringing in the window">
      Jump <input v-model.number="jump" type="number" min="0" :max="TOUR_JUMP_MAX_MS" step="0.5" placeholder="Auto"
        aria-label="Jump, ms">
    </label>
    <label title="Share of the auto jump's settling time kept: 1 settles fully, lower jumps quicker">
      Q <input v-model.number="quality" type="number" :min="TOUR_QUALITY.min" :max="TOUR_QUALITY.max" step="0.05"
        aria-label="Jump quality">
    </label>
    <span class="achieved" title="Mean jump flown · largest predicted path distortion in a window">
      {{ latest ? `${latest.jumpMs.toFixed(1)} ms · ${latest.strayDeg.toFixed(3)}°` : "—" }}
    </span>
  </div>
</template>

<style scoped>
.tour-jump, label { display: flex; align-items: center; gap: 4px; }
.tour-jump { gap: 8px; font-size: 12px; white-space: nowrap; }
input { width: 4.5em; font: inherit; font-variant-numeric: tabular-nums; }
.achieved { min-width: 9.5em; color: var(--text-muted); font-variant-numeric: tabular-nums; }
</style>
