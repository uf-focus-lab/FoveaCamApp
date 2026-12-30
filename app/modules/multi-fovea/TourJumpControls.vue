<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { TourHop } from "./contract";
import UiNumberField from "@src/ui/UiNumberField.vue";
import { mdeg } from "./rolling-view";
import { TOUR_JUMP_MAX_MS, TOUR_QUALITY } from "./planner/jumps";

const props = defineProps<{ hops?: Record<string, TourHop>; running: boolean }>();
const jumpMs = defineModel<number>("jumpMs", { required: true });
const quality = defineModel<number>("quality", { required: true });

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
    <label :title="`Jump between windows, ms · empty = auto\n${flown}: ${achieved}`">
      Jump <UiNumberField v-model="jumpMs" class="jump" label="Jump, ms, empty is auto" unit="ms" :empty-value="0" placeholder="auto" bounded
        :min="0" :max="TOUR_JUMP_MAX_MS" :step="0.5" :digits="1" />
    </label>
    <label title="Quality · share of the settled gap kept">
      Q <UiNumberField v-model="quality" class="quality" label="Jump quality" bounded
        :min="TOUR_QUALITY.min" :max="TOUR_QUALITY.max" :step="0.05" :digits="2" />
    </label>
    <span class="achieved" :title="flown">{{ achieved }}</span>
  </div>
</template>

<style scoped>
.tour-jump, label { display: flex; align-items: center; gap: var(--sp-4); }
.tour-jump { flex-wrap: wrap; gap: var(--sp-4) var(--sp-8); font-size: var(--fs-body); white-space: nowrap; }
.jump { inline-size: var(--w-label); }
.quality { inline-size: var(--w-number); }
.achieved { color: var(--text-muted); }
.achieved { width: 20ch; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
@container roster (width < 850px) {
  .achieved { display: none; }
}
@container scene (aspect-ratio >= 4/3) {
  .tour-jump { order: 2; width: 100%; }
  label { width: 100%; justify-content: space-between; }
}
</style>
