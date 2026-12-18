<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import { flashPulseUs, FLASHES_PER_BLOCK, MAX_AMPLITUDE_V, RINGS_PER_BLOCK, STUDY_HZ, type LiveSettings } from "./study";
const props = defineProps<{ settings: LiveSettings }>();
const response = computed(() => (props.settings.study ?? "response") === "response");
const frequencies = computed(() => STUDY_HZ[props.settings.study ?? "response"]);
const drives = computed(() => frequencies.value.map(frequencyHz => {
  const points = Array.from({ length: 101 }, (_, i) =>
    i + "," + (12 - 11 * Math.sin(2 * Math.PI * i * frequencyHz / 500) * props.settings.amplitudeV / MAX_AMPLITUDE_V));
  return { frequencyHz, points: points.join(" ") };
}));
</script>

<template>
  <section class="guide">
    <div class="steps">
      <h1>{{ response ? 'Measure mirror response' : 'Quick response check' }}</h1>
      <ol>
        <li>Connect the controller and three configured cameras. Check the trigger and strobe lines for the selected foveas.</li>
        <li>Fix a single diffuse LED in the wide camera’s view. Reduce reflections and enter the PWM frequency and duty cycle.</li>
        <li v-if="settings.autoAlign !== false">Select <strong>Align</strong> and leave the LED in place. If the wide camera cannot locate it, switch off Auto-align for manual preview.</li>
        <li v-else>Open manual preview and position the LED inside each selected guide.</li>
        <li>When the selected views show <strong>LED ready</strong>, select <strong>Start calibration</strong>. Keep the rig and LED still during the scan.</li>
      </ol>
    </div>
    <div class="plan">
      <h2>Planned drive · X then Y</h2>
      <table>
        <thead><tr><th>Drive</th><th>Amplitude</th><th>200 ms</th></tr></thead>
        <tbody>
          <tr v-for="drive of drives" :key="drive.frequencyHz">
            <th>{{ drive.frequencyHz }} Hz</th><td>±{{ settings.amplitudeV.toFixed(2) }} V</td>
            <td><svg viewBox="0 0 100 24" aria-hidden="true"><path d="M0 12H100" />
              <polyline class="drive" :points="drive.points" />
            </svg></td>
          </tr>
        </tbody>
      </table>
      <p>{{ drives.length * 2 }} sweeps · {{ FLASHES_PER_BLOCK }} flashes + {{ RINGS_PER_BLOCK }} rings each per eye</p>
      <p>{{ (settings.dutyPct * 10_000 / settings.hz).toFixed(1) }} µs LED pulse · {{ flashPulseUs(settings) }} µs exposure</p>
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
