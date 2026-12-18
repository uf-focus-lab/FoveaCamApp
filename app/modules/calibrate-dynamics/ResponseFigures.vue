<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { DynamicsResult } from "./contract";
import { BASELINE_FILTER_HZ, CORNER_PER_SETTING, magnitude, response, unwrappedLag, type PlantAxis } from "./plant";
import ResponsePlot from "./ResponsePlot.vue";
import { AXIS_COLOR } from "./step-frame";
import { LIVE_AXES, type ChannelFit, type LiveEye, type ToneFit } from "./study";

const props = defineProps<{
  eyes: readonly LiveEye[];
  tones: readonly ToneFit[];
  result: DynamicsResult | null;
  /** Extends the frequency axis to the fitted resonance and draws the fit's bounds. */
  fit?: boolean;
}>();
const filterHz = BASELINE_FILTER_HZ * CORNER_PER_SETTING;
const measuredEnd = computed(() => Math.max(10, ...props.tones.map(t => t.frequencyHz)) * 1.1);
const end = computed(() => {
  if (!props.fit) return measuredEnd.value;
  const resonance = Math.max(0, ...(props.result?.channels ?? []).map(c => c.resonanceHz.max ?? c.resonanceHz.value));
  return Math.min(4 * measuredEnd.value, Math.max(measuredEnd.value, 1.15 * resonance));
});
const grid = computed(() => Array.from({ length: 81 }, (_, i) => end.value * i / 80));

/** Lag of a curve, continuous from the lowest frequency. */
function lagCurve(plant: PlantAxis) {
  let previous = 0;
  return grid.value.map(f => {
    const h = response(plant, f), lag = -Math.atan2(h.im, h.re);
    previous += lag - previous - 2 * Math.PI * Math.round((lag - previous) / (2 * Math.PI));
    return previous * 180 / Math.PI;
  });
}

/** Envelope of the model over the corners of the fitted intervals. */
function band(fit: ChannelFit) {
  const range = (b: ChannelFit["resonanceHz"]) => [b.min ?? b.value, b.value, b.max ?? b.value];
  const plants = range(fit.resonanceHz).flatMap(resonanceHz => range(fit.q).flatMap(q =>
    [fit.delayUs.min ?? fit.delayUs.value, fit.delayUs.max ?? fit.delayUs.value].map(delayUs =>
      ({ resonanceHz, q, delayUs, filterCornerHz: filterHz }))));
  const gains = plants.map(p => grid.value.map(f => magnitude(response(p, f))));
  const lags = plants.map(lagCurve);
  const envelope = (curves: number[][]) => grid.value.map((x, i) => ({ x,
    lo: Math.min(...curves.map(c => c[i])), hi: Math.max(...curves.map(c => c[i])) }));
  return { gain: envelope(gains), lag: envelope(lags) };
}

const series = computed(() => props.eyes.flatMap(eye => LIVE_AXES.map(axis => {
  const rows = props.tones.filter(t => t.eye === eye && t.axis === axis).sort((a, b) => a.frequencyHz - b.frequencyHz);
  const fit = props.result?.channels.find(c => c.eye === eye && c.axis === axis);
  const scale = fit?.gainPxV ?? (rows.find(t => t.h) ? magnitude(rows.find(t => t.h)!.h!) : 1);
  const plant = fit && { resonanceHz: fit.resonanceHz.value, q: fit.q.value, delayUs: fit.delayUs.value, filterCornerHz: filterHz };
  const lag = unwrappedLag(rows);
  const name = eye + " " + axis.toUpperCase();
  const color = AXIS_COLOR[eye][axis];
  const bounds = props.fit && fit ? band(fit) : null;
  const mark = props.fit && fit ? { lo: fit.resonanceHz.min ?? fit.resonanceHz.value, value: fit.resonanceHz.value,
    hi: fit.resonanceHz.max ?? fit.resonanceHz.value } : undefined;
  const lagLine = plant ? lagCurve(plant) : [];
  return {
    name, color, fit, provisional: !!fit && (fit.provisional || !!props.result?.records[eye]?.provisional),
    gain: { name, color, mark, band: bounds?.gain,
      dots: rows.flatMap(t => [
        ...(t.h ? [{ x: t.frequencyHz, y: magnitude(t.h) / scale, title: t.frequencyHz + " Hz · " + t.flashes + " flashes" }] : []),
        ...(t.ringPxV !== null ? [{ x: t.frequencyHz, y: t.ringPxV / scale, title: t.frequencyHz + " Hz · ring" }] : []),
      ]),
      line: plant ? grid.value.map(f => ({ x: f, y: magnitude(response(plant, f)) })) : [] },
    phase: { name, color, mark, band: bounds?.lag,
      dots: rows.flatMap((t, i) => lag[i] === null ? [] : [{ x: t.frequencyHz, y: lag[i]! * 180 / Math.PI }]),
      line: lagLine.map((y, i) => ({ x: grid.value[i], y })) },
  };
})));
const bound = (b: { value: number; min?: number; max?: number }, digits = 0) => b.value.toFixed(digits);
const provisionalTitle = computed(() => ["Provisional: an interval reaches the search edge or spans more than a fifth of its value",
  ...(props.result?.issues ?? [])].join("\n"));
const interval = (b: { value: number; min?: number; max?: number }, digits = 0) =>
  (b.min ?? b.value).toFixed(digits) + " – " + (b.max ?? b.value).toFixed(digits);
</script>

<template>
  <section class="analysis" aria-label="Measured mirror response">
    <header><strong title="Gain relative to rest">|H|</strong></header>
    <ResponsePlot title="Gain against drive frequency (Hz)" :end="end" :series="series.map(s => s.gain)" />
    <header><strong title="Phase lag (°)">∠</strong></header>
    <ResponsePlot title="Phase lag against drive frequency (Hz)" :end="end" :series="series.map(s => s.phase)" />
    <table>
      <thead><tr><th /><th title="Resonance (Hz)">f₀</th><th title="Quality factor">Q</th><th title="Delay (µs)">τ</th><th /></tr></thead>
      <tbody>
        <tr v-for="s in series" :key="s.name" :class="{ provisional: s.provisional }">
          <th :style="{ color: s.color }">{{ s.name }}</th>
          <td :title="s.fit && interval(s.fit.resonanceHz)">{{ s.fit ? bound(s.fit.resonanceHz) : '—' }}</td>
          <td :title="s.fit && interval(s.fit.q, 1)">{{ s.fit ? bound(s.fit.q, 1) : '—' }}</td>
          <td :title="s.fit && interval(s.fit.delayUs)">{{ s.fit ? bound(s.fit.delayUs) : '—' }}</td>
          <td><StateGlyph :class="{ hidden: !s.provisional }"
            state="warning" :title="provisionalTitle" :size="12" /></td>
        </tr>
      </tbody>
    </table>
  </section>
</template>

<style scoped>
.analysis { display: grid; gap: 6px; min-width: 0; align-content: start; }
header { display: flex; gap: 4px; align-items: center; }
thead th { color: var(--text-muted); font-weight: normal; }
table { width: 100%; border-collapse: collapse; text-align: right; font-variant-numeric: tabular-nums; }
th, td { padding: 2px 4px; border-bottom: 1px solid var(--border); white-space: nowrap; }
th:first-child { text-align: left; }
.provisional td { color: var(--warn); }
.hidden { visibility: hidden; }
</style>
