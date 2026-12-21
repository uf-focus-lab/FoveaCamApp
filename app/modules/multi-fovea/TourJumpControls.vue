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

/** A predicted distortion in mdeg, coarse: a prediction, not a measurement. */
function mdeg(rad: number): string {
  const m = rad * 180e3 / Math.PI;
  return m < 0.1 ? "<0.1" : m < 10 ? m.toFixed(1) : m.toFixed(0);
}

const achieved = computed(() => {
  const hops = props.running ? Object.values(props.hops ?? {}) : [];
  if (!hops.length) return "—";
  const meanMs = hops.reduce((s, h) => s + h.jumpUs, 0) / hops.length / 1000;
  return `${meanMs.toFixed(1)} ms · ${mdeg(Math.max(...hops.map(h => h.strayRad)))} mdeg`;
});
</script>

<template>
  <div class="tour-jump">
    <label title="Jump · leaving one window to opening the next, ms · empty is auto · shorter distorts the path more">
      Jump <input v-model.number="jump" type="number" min="0" :max="TOUR_JUMP_MAX_MS" step="0.5" placeholder="auto"
        aria-label="Jump, ms, empty is auto"><span class="unit">ms</span>
    </label>
    <label title="Quality · share of the auto jump's settling time kept, and of the ringing a strip's turns may leave · 1 settles fully, lower is quicker">
      Q <input v-model.number="quality" type="number" :min="TOUR_QUALITY.min" :max="TOUR_QUALITY.max" step="0.05"
        aria-label="Jump quality">
    </label>
    <span class="achieved" title="Mean jump flown · largest predicted path distortion in a window">{{ achieved }}</span>
  </div>
</template>

<style scoped>
.tour-jump, label { display: flex; align-items: center; gap: 4px; }
.tour-jump { gap: 8px; font-size: 12px; white-space: nowrap; }
input { width: 4.5em; font: inherit; font-variant-numeric: tabular-nums; }
.unit, .achieved { color: var(--text-muted); }
.achieved { width: 20ch; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
</style>
