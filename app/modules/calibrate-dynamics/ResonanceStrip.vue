<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { Status } from "@src/ui/status";
import { NOMINAL_MIRROR } from "./plant";
import { CONFIRM_HALF_WIDTH, type AxisVerdict } from "./records";

export type ResonanceRow = {
  name: string;
  color: string;
  /** Fitted resonance interval and value, Hz; null before the fit. */
  fit: { lo: number; value: number; hi: number } | null;
  /** The controller's stored resonance, Hz. */
  stored: number | null;
  /** The fit against the stored record; null before the fit. */
  verdict: AxisVerdict | null;
  /** Nothing stored and the fit's interval is wide. */
  provisional: boolean;
};

const props = defineProps<{ rows: readonly ResonanceRow[]; measuredEnd: number }>();
const hatchId = "f0-hatch-" + Math.random().toString(36).slice(2, 8);

// Twice the resonance in question: bars and stored marks stay comparable however wide an interval runs.
const span = computed(() => {
  const top = 2 * Math.max(NOMINAL_MIRROR.resonanceHz, ...props.rows.flatMap(r => r.stored !== null ? [r.stored] : []));
  const step = niceStep(top / 4);
  return { end: Math.ceil(top / step) * step, step };
});
const ticks = computed(() => Array.from({ length: Math.round(span.value.end / span.value.step) + 1 }, (_, i) => i * span.value.step));
const x = (hz: number) => 100 * Math.max(0, Math.min(hz, span.value.end)) / span.value.end;
const beyond = (hz: number) => hz > span.value.end;

function niceStep(raw: number) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  return [1, 2, 2.5, 5, 10].map(m => m * p).find(s => s >= raw) ?? 10 * p;
}
const VERDICT: Record<AxisVerdict, { state: Status; text: string }> = {
  none: { state: "idle", text: "Nothing stored · writes the fit" },
  "no-evidence": { state: "idle", text: "No evidence: the study cannot bound f₀ · stored kept" },
  unconfirmed: { state: "idle", text: "Cannot confirm: interval wider than ±2% · stored kept" },
  consistent: { state: "ok", text: "Consistent with the stored record within ±2% · keeps it" },
  refines: { state: "ok", text: "Refines the stored record · writes the fit" },
  conflicts: { state: "fault", text: "Contradicts the stored record · choose Keep or Replace" },
  failed: { state: "fault", text: "Ladder failed · stored kept" },
};
const stateOf = (r: ResonanceRow): Status => r.verdict === null ? "idle"
  : r.verdict === "none" ? (r.provisional ? "warning" : "idle") : VERDICT[r.verdict].state;
const hz = (v: number) => v.toFixed(0);
const title = (r: ResonanceRow) => [
  r.name,
  r.fit ? `f₀ ${hz(r.fit.value)} Hz · interval ${hz(r.fit.lo)}–${hz(r.fit.hi)} Hz` : "No fit",
  r.stored !== null ? `stored ${hz(r.stored)} Hz` : "Nothing stored",
  ...(r.verdict ? [VERDICT[r.verdict].text] : []),
  ...(r.verdict === "conflicts" && r.fit && (r.fit.hi - r.fit.lo) / 2 > CONFIRM_HALF_WIDTH * r.fit.value
    ? [`its own interval is ±${(50 * (r.fit.hi - r.fit.lo) / r.fit.value).toFixed(0)}%, looser than the ±${100 * CONFIRM_HALF_WIDTH}% the planner needs`] : []),
  ...(r.verdict === "none" && r.provisional ? ["Provisional"] : []),
].join(" · ");
</script>

<template>
  <div class="strip" role="img" aria-label="Resonance interval per axis against the stored value">
    <div v-for="r in rows" :key="r.name" class="row" :title="title(r)">
      <span class="name" :style="{ color: r.color }">{{ r.name }}</span>
      <svg class="track" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true">
        <line class="axis" x1="0" y1="6" x2="100" y2="6" />
        <defs>
          <pattern :id="hatchId" width="2" height="2" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="2" class="hatch" />
          </pattern>
        </defs>
        <line class="measured" :x1="x(measuredEnd)" :x2="x(measuredEnd)" y1="0" y2="12"><title>Highest measured frequency {{ hz(measuredEnd) }} Hz</title></line>
        <template v-if="r.fit">
          <rect :class="['bar', r.verdict, { provisional: r.verdict === 'none' && r.provisional }]" :x="x(r.fit.lo)" y="3"
            :width="Math.max(.4, x(r.fit.hi) - x(r.fit.lo))" height="6"
            :style="{ color: r.color, ...(r.verdict === 'no-evidence' ? { fill: `url(#${hatchId})` } : {}) }"><title>Fitted interval {{ hz(r.fit.lo) }}–{{ hz(r.fit.hi) }} Hz</title></rect>
          <path v-if="beyond(r.fit.hi)" :class="['open', r.verdict]" d="M97 1L100 6L97 11" :style="{ color: r.color }"><title>Interval runs past the scale</title></path>
          <line v-if="!beyond(r.fit.value)" :class="['value', r.verdict]" :x1="x(r.fit.value)" :x2="x(r.fit.value)" y1="1" y2="11"
            :style="{ color: r.color }"><title>Fitted f₀ {{ hz(r.fit.value) }} Hz</title></line>
        </template>
      </svg>
      <span v-if="r.stored !== null" :class="['stored', r.verdict]" :title="`Stored f₀ ${hz(r.stored)} Hz`"
        :style="{ left: `calc(var(--name) + (100% - var(--name) - var(--glyph)) * ${x(r.stored) / 100})` }" />
      <span v-if="r.verdict === 'no-evidence' || r.verdict === 'unconfirmed'" class="none-mark" :title="VERDICT[r.verdict].text">{{ r.verdict === 'no-evidence' ? '–' : '?' }}</span>
      <StateGlyph v-else :class="{ hidden: stateOf(r) === 'idle' }" :state="stateOf(r)" :size="12" :title="r.verdict ? VERDICT[r.verdict].text : undefined" />
    </div>
    <div class="row ticks" aria-hidden="true">
      <span class="name" />
      <span class="labels">
        <span v-for="t in ticks" :key="t" :style="{ left: x(t) + '%' }">{{ t }}</span>
      </span>
      <span class="unit">Hz</span>
    </div>
  </div>
</template>

<style scoped>
.strip { --name: 4ch; --glyph: 24px; display: grid; gap: 2px; font-variant-numeric: tabular-nums; }
.row { position: relative; display: grid; grid-template-columns: var(--name) minmax(0, 1fr) var(--glyph); align-items: center;
  height: 14px; }
.name { font-weight: 600; white-space: nowrap; }
.track { width: 100%; height: 12px; display: block; }
.track * { vector-effect: non-scaling-stroke; }
.axis { stroke: var(--border-strong); stroke-width: 1px; }
.measured { stroke: var(--text-muted); stroke-width: 1px; stroke-dasharray: 3 2; }
.bar { fill: currentColor; opacity: .45; stroke: currentColor; stroke-width: 1px; }
.bar.conflicts { fill: var(--danger); stroke: var(--danger); opacity: .5; }
.open { fill: none; stroke: currentColor; stroke-width: 1.5px; }
.open.conflicts { stroke: var(--danger); }
.stored.conflicts { border-color: var(--danger); }
.bar.provisional { fill: var(--warn); stroke: var(--warn); stroke-dasharray: 3 2; opacity: .35; }
.value { stroke: currentColor; stroke-width: 2px; }
.bar.no-evidence { opacity: .3; stroke-dasharray: 2 2; }
.value.no-evidence, .open.no-evidence { opacity: .35; }
.hatch { stroke: currentColor; stroke-width: 1px; vector-effect: none; }
.none-mark { text-align: center; color: var(--text-muted); }
.stored { position: absolute; top: 50%; width: 8px; height: 8px; margin: -4px 0 0 -4px; transform: rotate(45deg);
  border: 1.5px solid var(--text-bright); background: var(--bg-canvas); pointer-events: none; }
.hidden { visibility: hidden; }
.ticks { height: 12px; color: var(--text-muted); font-size: 10px; }
.labels { position: relative; height: 12px; }
.labels > span { position: absolute; transform: translateX(-50%); }
.unit { text-align: right; }
</style>
