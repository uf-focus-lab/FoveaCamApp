<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import { frequencyBlocks, VISITS_PER_BLOCK } from "./frequency-plan";
import { MAX_AMPLITUDE_V, SWEEP_US, VISITS_PER_AXIS, type LiveSettings } from "./live-plan";

const props = defineProps<{ settings: LiveSettings }>();
const response = computed(() => props.settings.study === "response");
const blocks = computed(() => response.value ? frequencyBlocks(props.settings.amplitudeV) :
  ([0, 90] as const).map(angleDeg => ({ angleDeg, waveform: "triangle", frequencyHz: 500_000 / SWEEP_US,
    amplitudeV: props.settings.amplitudeV })));
const directions = computed(() => [...new Set(blocks.value.map(b => b.angleDeg))]);
const drives = computed(() => blocks.value.filter(b => b.angleDeg === 0).map(b => {
  const points = Array.from({ length: 101 }, (_, i) => {
    const t = i * b.frequencyHz / 500;
    const v = b.waveform === "sine" ? Math.sin(2 * Math.PI * t) : 1 - 4 * Math.abs(t - Math.floor(t + .25) - .25);
    return i + "," + (12 - 11 * v * b.amplitudeV / MAX_AMPLITUDE_V);
  });
  return { ...b, points: points.join(" ") };
}));
</script>

<template>
  <section class="guide">
    <div class="steps">
      <h1>{{ response ? 'Measure mirror response' : 'Check optical lag' }}</h1>
      <p>{{ response ? 'Compare the measured LED path with the model’s prediction on separate sweeps.'
        : 'Estimate the time between the mirror command and the observed motion on X and Y.' }}</p>
      <ol>
        <li>Connect the controller and three configured cameras. Check the trigger and strobe lines for the selected foveas.</li>
        <li>Fix a single diffuse LED in the wide camera’s view. Reduce reflections and enter the PWM frequency and duty cycle.</li>
        <li v-if="settings.autoAlign !== false">Select <strong>Align</strong> and leave the LED in place. If the wide camera cannot locate it, switch off Auto-align for manual preview.</li>
        <li v-else>Open manual preview and position the LED inside each selected guide.</li>
        <li>When the selected views show <strong>LED ready</strong>, select <strong>Start calibration</strong>. Keep the rig and LED still during the scan.</li>
      </ol>
    </div>
    <div class="plan">
      <h2>Planned scan · 120 Hz filter</h2>
      <div class="directions" aria-label="Scan directions">
        <span v-for="angle in directions" :key="angle">
          <svg viewBox="-16 -16 32 32" aria-hidden="true">
            <circle r="14" />
            <path class="drive" d="M-14 0H14" :transform="'rotate(' + (-angle) + ')'" />
          </svg>
          {{ angle }}°
        </span>
      </div>
      <table>
        <thead><tr><th>Waveform</th><th>Drive</th><th>Amplitude</th><th>200 ms</th></tr></thead>
        <tbody>
          <tr v-for="drive of drives" :key="drive.waveform + drive.frequencyHz">
            <th>{{ drive.waveform }}</th><td>{{ drive.frequencyHz }} Hz</td><td>±{{ drive.amplitudeV.toFixed(2) }} V</td>
            <td><svg viewBox="0 0 100 24" aria-hidden="true"><path d="M0 12H100" />
              <polyline class="drive" :points="drive.points" />
            </svg></td>
          </tr>
        </tbody>
      </table>
      <p>{{ blocks.length }} sweeps · {{ blocks.length * (response ? VISITS_PER_BLOCK : VISITS_PER_AXIS) * 8 }} exposures per eye</p>
      <p>{{ (settings.dutyPct * 10_000 / settings.hz).toFixed(1) }} µs LED pulse · {{ Math.round(500_000 / settings.hz) }} µs exposure</p>
    </div>
  </section>
</template>

<style scoped>
.guide { max-width: 1120px; margin: 5px auto; display: grid; grid-template-columns: 1.1fr 1fr; align-items: start; gap: 28px; }
.steps { font-size: 13px; line-height: 1.5; }
h1 { font-size: 18px; margin: 0 0 6px; }
h2 { font-size: 14px; margin: 0; }
p { margin: 8px 0; color: var(--text-muted); }
ol { margin: 14px 0 0; padding-left: 2em; display: grid; gap: 10px; }
li::marker { color: var(--accent-bright); }
.plan { padding: 14px 16px; background: var(--bg-panel-alt); border-left: 2px solid var(--accent); }
.directions { display: flex; gap: 20px; margin: 14px 0; }
.directions span { display: flex; gap: 6px; align-items: center; }
.directions svg { width: 30px; }
svg { display: block; fill: none; stroke: var(--border-muted); }
.drive { stroke: var(--role-l); stroke-width: 1.6; }
table { width: 100%; border-collapse: collapse; }
thead th { color: var(--text-muted); font-weight: normal; }
th, td { text-align: right; white-space: nowrap; padding: 4px 0 4px 9px; border-bottom: 1px solid var(--border); }
th:first-child { text-align: left; padding-left: 0; text-transform: capitalize; }
td svg { width: 100%; max-height: 30px; }
td:last-child { width: 32%; }
@media(max-width: 830px) { .guide { grid-template-columns: 1fr; gap: 16px; } }
</style>
