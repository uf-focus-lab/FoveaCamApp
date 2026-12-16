<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import { interiorPulse } from "./clock";
import type { LiveDraft } from "./contract";
import type { LiveObservation } from "./live-estimate";
import { LIVE_AXES, type LiveEye } from "./live-plan";

const props = defineProps<{
  eyes: readonly LiveEye[];
  observations: readonly LiveObservation[];
  sweepUs: number;
  draft: LiveDraft | null;
  scanning: boolean;
  block: number;
}>();

const timeTicks = [-1, -0.5, 0, 0.5, 1];
const x = (ms: number) => (50 + ms * 50_000 / props.sweepUs) + "%";

const plots = computed(() => props.eyes.map(eye => {
  const axis = LIVE_AXES[props.block] ?? "x";
  const frames = props.observations.filter(o => o.eye === eye && o.axis === axis);
  const points = frames.flatMap(({ riseUs, fallUs, reversalUs, spot, visit }) => {
    if (!spot) return [];
    const pulse = props.draft && interiorPulse(props.draft.clock, props.draft.settings.dutyPct, riseUs, fallUs);
    // Match estimateLive's periodic time origin. Until a clock is fitted the
    // exposure midpoint is an estimate, including for rejected runs.
    const dt = (pulse?.pulseUs ?? (riseUs + fallUs) / 2) - reversalUs;
    const period = 2 * props.sweepUs;
    const ms = (dt - period * Math.round(dt / period)) / 1000;
    const excluded = !!spot.rejection || (!!props.draft && !pulse);
    return [{ ms, px: spot[axis], visit, excluded }];
  });
  const values = points.map(p => p.px);
  const min = Math.min(...values), max = Math.max(...values);
  const span = Math.max(2, max - min);
  const mid = points.length ? Math.round((min + max) / 2) : 0;
  const step = Math.ceil(span / 2 + 0.5);
  const y = (px: number) => (50 - 47 * (px - mid) / step) + "%";
  return { axis, eye, points, y, ticks: [mid + step, mid, mid - step], frames: frames.length,
    label: (eye === "L" ? "Left" : "Right") + " · " + axis.toUpperCase() };
}));

const delay = computed(() => {
  if (!props.draft) return;
  // All channels share the same time scale around the proposed correction.
  const { correctionUs, channels } = props.draft;
  const half = Math.max(250, ...channels.flatMap(c => [
    Math.abs(c.delayUs - correctionUs) + c.uncertaintyUs,
    Math.abs(c.validationUs - correctionUs),
  ]));
  return {
    start: Math.round(correctionUs - half), end: Math.round(correctionUs + half),
    at: (us: number) => (50 + 50 * (us - correctionUs) / half) + "%",
  };
});
</script>

<template>
  <section class="sweeps" aria-label="Optical response">
    <div class="legend">
      <strong>Spot position (px) vs. time from reversal (ms)</strong>
      <span class="rise">● + drive</span><span class="fall">● − drive</span>
      <span v-if="draft">○ Outside pulse window</span>
      <span class="timing">{{ draft ? 'PWM clock' : 'Exposure midpoint estimate' }}</span>
    </div>
    <div class="plots" :class="{ single: eyes.length === 1 }">
      <figure v-for="p of plots" :key="p.eye + p.axis">
        <figcaption>
          <strong>{{ p.label }}</strong>
          <span>{{ p.points.length }} flashes · {{ p.frames }} frames</span>
        </figcaption>
        <div class="graph">
          <svg width="100%" height="100%" role="img" :aria-label="p.label + ' spot position versus reversal time'">
            <g v-for="t of timeTicks" :key="t">
              <line :x1="50 + t * 50 + '%'" :x2="50 + t * 50 + '%'" y2="100%" :class="{ zero: t === 0 }" />
              <text :x="50 + t * 50 + '%'" y="100%" dy="15" text-anchor="middle">{{ t * sweepUs / 1000 }}</text>
            </g>
            <g v-for="v of p.ticks" :key="v">
              <line x2="100%" :y1="p.y(v)" :y2="p.y(v)" />
              <text v-if="p.points.length" x="-7" :y="p.y(v)" dy=".35em" text-anchor="end">{{ v }}</text>
            </g>
            <circle v-for="(point, i) of p.points" :key="i" :cx="x(point.ms)" :cy="p.y(point.px)" r="2.6"
              :class="point.excluded ? 'excluded' : point.ms < 0 ? 'rise' : 'fall'">
              <title>Visit {{ point.visit }} · {{ point.ms.toFixed(3) }} ms · {{ point.px.toFixed(2) }} px</title>
            </circle>
          </svg>
          <span v-if="!p.points.length" class="empty">{{ p.frames ? 'No flashes detected' : scanning ? 'Waiting for frames' : 'No timed frames' }}</span>
        </div>
      </figure>
    </div>
    <section v-if="draft && delay" class="results" aria-label="Validated mirror timing">
      <div class="summary">
        <strong>{{ eyes.length === 2 ? 'Shared' : plots[0].eye === 'L' ? 'Left only' : 'Right only' }} · {{ draft.correctionUs }} µs</strong>
        <span>PWM {{ draft.clock.hz.toFixed(4) }} Hz</span>
        <span v-if="eyes.length === 1">A shared correction needs both eyes.</span>
        <span class="timing">● Fit ± uncertainty &nbsp; <b class="check">◆</b> Held out</span>
      </div>
      <table>
        <thead>
          <tr><th>Axis</th><th>Delay (µs)</th><th>Test (µs)</th><th>Pulses</th><th>RMS (px)</th>
            <th class="scale"><div><span>{{ delay.start }}</span><span>{{ draft.correctionUs }} µs</span><span>{{ delay.end }}</span></div></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c of draft.channels" :key="c.eye + c.axis">
            <th>{{ c.eye }} {{ c.axis.toUpperCase() }}</th>
            <td>{{ c.delayUs.toFixed(0) }} ± {{ c.uncertaintyUs }}</td>
            <td>{{ c.validationUs.toFixed(0) }}</td>
            <td>{{ c.n }} / {{ c.validationCount }}</td>
            <td>{{ c.rmsPx.toFixed(2) }}</td>
            <td>
              <svg width="100%" height="16" aria-hidden="true">
                <line x1="50%" x2="50%" y2="100%" class="zero" />
                <line :x1="delay.at(c.delayUs - c.uncertaintyUs)" :x2="delay.at(c.delayUs + c.uncertaintyUs)" y1="8" y2="8" class="interval" />
                <circle :cx="delay.at(c.delayUs)" cy="8" r="3.5" fill="var(--text)" />
                <text :x="delay.at(c.validationUs)" y="8" dy=".35em" text-anchor="middle" class="check">◆</text>
              </svg>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  </section>
</template>

<style scoped>
.sweeps { display: grid; gap: 9px; font-variant-numeric: tabular-nums; }
.legend, .summary, figcaption { display: flex; align-items: baseline; gap: 5px 15px; flex-wrap: wrap; }
.timing, figcaption span { margin-left: auto; color: var(--text-muted); }
.plots { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 18px; }
figure { margin: 0; background: var(--bg-panel-alt); min-width: 0; padding: 8px 12px; }
.graph { margin: 10px 8px 17px 35px; height: clamp(130px, 25vh, 260px); position: relative; }
.single .graph { height: clamp(130px, 25vh, 260px); }
.graph svg { position: absolute; inset: 0; }
svg { overflow: visible; display: block; }
line { stroke: var(--border); }
.zero { stroke: var(--border-muted); }
.interval { stroke: var(--text); stroke-width: 2; }
text { font: 11px var(--font-mono); fill: var(--text-muted); }
.rise { color: var(--role-l); fill: currentColor; }
.fall { color: var(--role-r); fill: currentColor; }
.excluded { fill: none; stroke: var(--text-muted); }
.check { fill: var(--warn); color: var(--warn); }
.empty { position: absolute; inset: 0; display: grid; place-items: center; color: var(--text-muted); }
.results { overflow-x: auto; }
.summary { margin-bottom: 4px; }
.summary strong { color: var(--text); font-size: 14px; }
table { font-size: 11px; width: 100%; border-collapse: collapse; white-space: nowrap; text-align: right; }
thead th { color: var(--text-muted); font-weight: normal; }
th, td { padding: 3px 4px; }
tr { border-bottom: 1px solid var(--border); }
th:first-child { text-align: left; }
.scale { width: 40%; min-width: 125px; }
.scale div { display: flex; justify-content: space-between; }
@media (max-width: 690px) {
  .plots { grid-template-columns: 1fr; }
}
</style>
