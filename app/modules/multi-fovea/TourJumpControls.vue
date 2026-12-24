<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { TourHop } from "./contract";
import { mdeg } from "./rolling-view";
import { TOUR_JUMP_MAX_MS, TOUR_QUALITY } from "./planner/jumps";

const props = defineProps<{ hops?: Record<string, TourHop>; running: boolean }>();
const jumpMs = defineModel<number>("jumpMs", { required: true });
const quality = defineModel<number>("quality", { required: true });

const jump = computed({
  get: () => jumpMs.value > 0 ? jumpMs.value : null,
  set: (v: number | string | null) => { jumpMs.value = typeof v === "number" && v > 0 ? v : 0; },
});

const BOUNDS: Record<string, string> = { readout: "camera readout", code: "code clock", transfer: "row transfer", deadline: "code deadline" };

const hops = computed(() => props.running ? Object.values(props.hops ?? {}) : []);
const achieved = computed(() => {
  if (!hops.value.length) return "—";
  const meanMs = hops.value.reduce((s, h) => s + h.jumpUs, 0) / hops.value.length / 1000;
  return `${meanMs.toFixed(1)} ms · ${mdeg(Math.max(...hops.value.map(h => h.strayRad)))} mdeg`;
});
const held = computed(() => [...new Set(hops.value.map(h => h.bound && BOUNDS[h.bound]).filter(Boolean))].join(", "));
const flown = computed(() => `Mean gap flown · largest predicted path distortion in a window${held.value ? ` · held by ${held.value}` : ""}`);
</script>

<template>
  <div class="tour-jump">
    <label :title="`Jump · one window closing to the next opening, ms · empty is auto · shorter distorts the path more\n${flown}: ${achieved}`">
      Jump <input v-model.lazy.number="jump" type="number" min="0" :max="TOUR_JUMP_MAX_MS" step="0.5" placeholder="auto"
        aria-label="Jump, ms, empty is auto"><span class="unit">ms</span>
    </label>
    <label title="Quality · share of the settled gap kept · 1 settles fully, 0 opens each window as the last closes">
      Q <input v-model.lazy.number="quality" type="number" :min="TOUR_QUALITY.min" :max="TOUR_QUALITY.max" step="0.05"
        aria-label="Jump quality">
    </label>
    <span class="achieved" :title="flown">{{ achieved }}</span>
  </div>
</template>

<style scoped>
.tour-jump, label { display: flex; align-items: center; gap: 4px; }
.tour-jump { flex-wrap: wrap; gap: 4px 8px; font-size: 12px; white-space: nowrap; }
input { width: 4.5em; box-sizing: border-box; padding: 2px 4px; font: inherit; font-variant-numeric: tabular-nums;
  color: var(--ui-text); background: transparent; border: 1px solid var(--ui-border); border-radius: 4px; color-scheme: dark; }
input::placeholder { color: var(--text-muted); }
.unit, .achieved { color: var(--text-muted); }
.achieved { width: 20ch; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
@container roster (width < 850px) {
  .achieved { display: none; }
}
</style>
