<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- The gain that the stored records describe, per eye and axis. -->
<script setup lang="ts">
import { computed } from "vue";
import type { Record2 } from "./contract";
import { BASELINE_FILTER_HZ, CORNER_PER_SETTING, magnitude, response } from "./plant";
import ResponsePlot from "./ResponsePlot.vue";
import { AXIS_COLOR } from "./step-frame";
import { LIVE_AXES, LIVE_EYES, type LiveEye } from "./study";

const { stored } = defineProps<{ stored: Partial<Record<LiveEye, Record2>> | null }>();
const END_HZ = 400, POINTS = 200;
const valueOf = (bounded: number | { value: number }) => typeof bounded === "number" ? bounded : bounded.value;
const series = computed(() => LIVE_EYES.flatMap(eye => LIVE_AXES.map(axis => {
  const record = stored?.[eye]?.[axis];
  const plant = record && { resonanceHz: valueOf(record.resonanceHz), q: valueOf(record.q), delayUs: valueOf(record.delayUs),
    filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING };
  return { name: `${eye} ${axis.toUpperCase()}`, color: AXIS_COLOR[eye][axis], dots: [], hollow: eye === "R",
    line: plant ? Array.from({ length: POINTS + 1 }, (_, i) => END_HZ * i / POINTS).map(x => ({ x, y: magnitude(response(plant, x)) })) : [] };
})));
</script>

<template>
  <section class="record-response" aria-label="Stored mirror response">
    <strong title="Gain relative to rest of the records on the controller">|H|</strong>
    <ResponsePlot title="Stored gain against drive frequency (Hz)" :end="END_HZ" x-unit="Hz" :series="series" :rest="[0, 1]" />
  </section>
</template>

<style scoped>
.record-response { container-type: inline-size; position: relative; display: grid; overflow: hidden; }
strong { position: absolute; color: var(--text-muted); font-size: var(--fs-label); line-height: var(--h-table-row); }
/* A low window has no room for its axis. */
@media (max-height: 700px) { .record-response { visibility: hidden; } }
</style>
