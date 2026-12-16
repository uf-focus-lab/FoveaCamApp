<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import { LIVE_AXES, type LiveEye } from "./live-plan";
import type { ResponseDraft } from "./contract";
import type { FrequencyBlock } from "./frequency-plan";
import type { Trace } from "./response";
import ResponsePlot from "./ResponsePlot.vue";

const props = defineProps<{
  eyes: readonly LiveEye[];
  block: number;
  plan?: FrequencyBlock;
  traces: readonly Trace[];
  response: ResponseDraft | null;
}>();

const selected = computed(() => props.eyes.map(eye => {
  const matches = (trace: Trace) => trace.block === props.block && trace.eye === eye;
  const timed = props.response?.traces.find(matches);
  const trace = timed ?? props.traces.find(matches);
  return {
    eye, trace, timed: !!timed,
    axes: LIVE_AXES.map(axis => ({
      name: eye + " " + axis.toUpperCase(),
      color: eye === "L" ? "var(--role-l)" : "var(--role-r)",
      dots: trace?.measured.map(p => ({ x: p.ms, y: p[axis] })) ?? [],
      line: trace?.predicted.map(p => ({ x: p.ms, y: p[axis] })) ?? [],
    })),
  };
}));
const heldOut = computed(() => props.plan && (props.plan.waveform === "triangle" || props.plan.angleDeg % 90 !== 0));
const regression = computed(() => {
  const channels = props.response?.channels;
  if (!channels?.length) return;
  const end = Math.max(...channels.flatMap(c => c.points.map(p => p.frequencyHz ** 2)));
  return { end, series: channels.map(c => ({
    name: c.eye + " " + c.axis.toUpperCase(),
    color: c.eye === "L" ? c.axis === "x" ? "var(--role-l)" : "#ab9aff" : c.axis === "x" ? "var(--role-r)" : "var(--warn)",
    dots: c.points.map(p => ({ x: p.frequencyHz ** 2, y: p.delayUs,
      title: p.frequencyHz + " Hz · " + p.delayUs.toFixed(1) + " µs · " + p.excessUs.toFixed(1) + " µs above intercept · " + p.gainPxV.toFixed(2) + " px/V" })),
    line: [0, end].map(x => ({ x, y: c.interceptUs + x * c.slopeUsPerHz2 })),
    channel: c,
  })) };
});
</script>

<template>
  <section class="analysis" aria-label="Measured mirror response">
    <header>
      <strong>{{ heldOut ? 'Held-out sweep' : 'Reference sweep' }} · position (px) vs. cycle time (ms)</strong>
      <span>{{ selected.every(p => p.timed) ? 'PWM clock' : 'Exposure midpoint' }}</span>
    </header>
    <div class="plots" :class="{ single: eyes.length === 1 }">
      <div v-for="{ eye, trace, axes } in selected" :key="eye">
        <div class="caption">
          <strong>{{ eye === 'L' ? 'Left' : 'Right' }} · {{ trace?.measured.length ?? 0 }} spots</strong>
          <span v-if="trace?.rmsPx != null">{{ trace.rmsPx.toFixed(2) }} px RMS</span>
        </div>
        <figure v-for="s in axes" :key="s.name">
          <figcaption>{{ s.name.slice(-1) }}</figcaption>
          <ResponsePlot :title="s.name + ' position (px) vs. time (ms)'" :end="1000 / (plan?.frequencyHz ?? 1)" :series="[s]" />
        </figure>
      </div>
    </div>
    <p>● Measured
      <template v-if="selected.some(t => t.trace?.predicted.length)">
        &nbsp; ━ {{ heldOut ? 'Predicted motion with aligned mean position' : 'Fitted motion' }}
        <template v-if="plan?.waveform === 'triangle'"> · first and third harmonics</template>
      </template>
    </p>
    <template v-if="regression">
      <header><strong>Effective optical delay (µs) vs. frequency² (Hz²)</strong></header>
      <ResponsePlot class="regression" title="Optical delay regression" :series="regression.series" :end="regression.end" />
      <table>
        <thead><tr><th>Axis</th><th>Intercept (µs)</th><th>Slope (µs/Hz²)</th><th>RMS (µs)</th></tr></thead>
        <tbody>
          <tr v-for="{ name, color, channel } in regression.series" :key="name">
            <th :style="{ color }">● {{ name }}</th>
            <td>{{ channel.interceptUs.toFixed(1) }}</td><td>{{ channel.slopeUsPerHz2.toFixed(4) }}</td>
            <td>{{ channel.rmsUs.toFixed(1) }}</td>
          </tr>
        </tbody>
      </table>
      <p>The intercept includes the filter and mirror response at low frequency. Hover over a point for gain and delay relative to the intercept.</p>
    </template>
    <ul v-if="response?.issues.length">
      <li v-for="(issue, i) of response.issues" :key="i">{{ issue }}</li>
    </ul>
  </section>
</template>

<style scoped>
.analysis { display: grid; gap: 8px; min-width: 0; }
header, .caption { display: flex; justify-content: space-between; gap: 4px; flex-wrap: wrap; align-items: center; }
span, p, thead th { color: var(--text-muted); font-weight: normal; }
.plots { display: grid; gap: 10px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.plots.single { grid-template-columns: 1fr; }
.caption { padding-bottom: 4px; }
figure { margin: 0; padding: 4px 5px 6px; background: var(--bg-panel-alt); position: relative; }
figcaption { position: absolute; right: 20px; top: 14px; font-size: 11px; color: var(--text-muted); }
.regression { height: clamp(60px, 10vh, 160px); }
p, ul { margin: 0; font-size: 11px; line-height: 1.45; }
ul { color: var(--danger-text); padding-left: 16px; }
table { width: 100%; border-collapse: collapse; text-align: right; }
th, td { padding: 2px 4px; border-bottom: 1px solid var(--border); }
th:first-child { text-align: left; }
</style>
