<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { DynamicsResult } from "./contract";
import { BASELINE_FILTER_HZ, CORNER_PER_SETTING, magnitude, response, unwrappedLag } from "./plant";
import { LIVE_AXES, type LiveEye, type ToneFit } from "./study";
import ResponsePlot from "./ResponsePlot.vue";

const props = defineProps<{
  eyes: readonly LiveEye[];
  tones: readonly ToneFit[];
  result: DynamicsResult | null;
}>();
const colors = {
  Lx: "var(--role-l)", Ly: "color-mix(in srgb, var(--role-l) 55%, white)",
  Rx: "var(--role-r)", Ry: "color-mix(in srgb, var(--role-r) 55%, white)",
} as const;
const end = computed(() => Math.max(10, ...props.tones.map(t => t.frequencyHz)) * 1.1);
const filterHz = BASELINE_FILTER_HZ * CORNER_PER_SETTING;

const series = computed(() => props.eyes.flatMap(eye => LIVE_AXES.map(axis => {
  const rows = props.tones.filter(t => t.eye === eye && t.axis === axis).sort((a, b) => a.frequencyHz - b.frequencyHz);
  const fit = props.result?.channels.find(c => c.eye === eye && c.axis === axis);
  const scale = fit?.gainPxV ?? (rows.find(t => t.h) ? magnitude(rows.find(t => t.h)!.h!) : 1);
  const plant = fit && { resonanceHz: fit.resonanceHz.value, q: fit.q.value, delayUs: fit.delayUs.value, filterCornerHz: filterHz };
  const curve = plant ? Array.from({ length: 61 }, (_, i) => end.value * i / 60) : [];
  const lag = unwrappedLag(rows);
  const name = eye + " " + axis.toUpperCase();
  const color = colors[(eye + axis) as keyof typeof colors];
  return {
    name, color, fit,
    gain: { name, color,
      dots: rows.flatMap(t => [
        ...(t.h ? [{ x: t.frequencyHz, y: magnitude(t.h) / scale, title: t.frequencyHz + " Hz · " + t.flashes + " flashes" }] : []),
        ...(t.ringPxV !== null ? [{ x: t.frequencyHz, y: t.ringPxV / scale, title: t.frequencyHz + " Hz · ring" }] : []),
      ]),
      line: plant ? curve.map(f => ({ x: f, y: magnitude(response(plant, f)) })) : [] },
    phase: { name, color,
      dots: rows.flatMap((t, i) => lag[i] === null ? [] : [{ x: t.frequencyHz, y: lag[i]! * 180 / Math.PI }]),
      line: plant ? curve.map(f => {
        const h = response(plant, f);
        return { x: f, y: -Math.atan2(h.im, h.re) * 180 / Math.PI };
      }) : [] },
  };
})));
const bound = (b: { value: number; min?: number; max?: number }, digits = 0) =>
  b.value.toFixed(digits) + " [" + (b.min ?? b.value).toFixed(digits) + ", " + (b.max ?? b.value).toFixed(digits) + "]";
</script>

<template>
  <section class="analysis" aria-label="Measured mirror response">
    <header><strong>|H| relative to rest</strong><span>● flashes and rings ━ fit</span></header>
    <ResponsePlot title="Gain against drive frequency (Hz)" :end="end" :series="series.map(s => s.gain)" />
    <header><strong>Phase lag (°)</strong></header>
    <ResponsePlot title="Phase lag against drive frequency (Hz)" :end="end" :series="series.map(s => s.phase)" />
    <table v-if="result?.channels.length">
      <thead><tr><th>Axis</th><th>Resonance (Hz)</th><th>Q</th><th>Delay (µs)</th><th>RMS (px/V)</th></tr></thead>
      <tbody>
        <tr v-for="s in series.filter(s => s.fit)" :key="s.name" :class="{ provisional: s.fit!.provisional }"
          :title="s.fit!.provisional ? 'Resonance not resolved below the filter corner' : undefined">
          <th :style="{ color: s.color }">● {{ s.name }}</th>
          <td>{{ bound(s.fit!.resonanceHz) }}</td><td>{{ bound(s.fit!.q, 1) }}</td>
          <td>{{ bound(s.fit!.delayUs) }}</td><td>{{ s.fit!.rms.toFixed(2) }}</td>
        </tr>
      </tbody>
    </table>
    <ul v-if="result?.issues.length">
      <li v-for="(issue, i) of result.issues" :key="i">{{ issue }}</li>
    </ul>
  </section>
</template>

<style scoped>
.analysis { display: grid; gap: 8px; min-width: 0; }
header { display: flex; justify-content: space-between; gap: 4px; flex-wrap: wrap; align-items: center; }
span, thead th { color: var(--text-muted); font-weight: normal; }
ul { margin: 0; font-size: 11px; line-height: 1.45; color: var(--danger-text); padding-left: 16px; }
table { width: 100%; border-collapse: collapse; text-align: right; font-variant-numeric: tabular-nums; }
th, td { padding: 2px 4px; border-bottom: 1px solid var(--border); white-space: nowrap; }
th:first-child { text-align: left; }
.provisional td { color: var(--warn); }
</style>
