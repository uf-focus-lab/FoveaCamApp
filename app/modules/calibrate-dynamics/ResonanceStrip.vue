<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script lang="ts">
import { NOMINAL_MIRROR } from "./plant";
import type { AxisChoice, AxisVerdict } from "./records";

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
  /** The operator's answer to a conflict. */
  choice?: AxisChoice | null;
};

/** Intervals at most this fraction of f₀ wide (half-width) are drawn on a zoomed span. */
export const NARROW_HALF_WIDTH = 0.1;
/** The zoomed span reaches past each row's stored and fitted f₀ by the larger of
 *  this many widest half-intervals and MIN_PAD of f₀. */
const PAD_HALF_WIDTHS = 3, MIN_PAD = 0.03;

export function resonanceSpan(rows: readonly Pick<ResonanceRow, "fit" | "stored">[]) {
  const fits = rows.flatMap(r => r.fit ? [r.fit] : []);
  const half = Math.max(0, ...fits.map(f => (f.hi - f.lo) / 2));
  const narrow = fits.length > 0 && fits.every(f => (f.hi - f.lo) / 2 <= NARROW_HALF_WIDTH * f.value);
  if (!narrow) {
    const top = 2 * Math.max(NOMINAL_MIRROR.resonanceHz, ...rows.flatMap(r => r.stored !== null ? [r.stored] : []));
    const step = niceStep(top / 4);
    return { from: 0, end: Math.ceil(top / step) * step, step };
  }
  const ends = rows.flatMap(r => {
    const values = [...(r.stored !== null ? [r.stored] : []), ...(r.fit ? [r.fit.lo, r.fit.hi] : [])];
    if (!values.length) return [];
    const lo = Math.min(...values), hi = Math.max(...values);
    const pad = Math.max(PAD_HALF_WIDTHS * half, MIN_PAD * (r.stored ?? r.fit!.value));
    return [lo - pad, hi + pad];
  });
  const lo = Math.max(0, Math.min(...ends)), hi = Math.max(...ends);
  const step = niceStep((hi - lo) / 5);
  return { from: lo, end: hi, step };
}

/** A conflict's cause as a token: the fit's f₀ less the stored one, Hz, signed. */
export const signed = (v: number, digits = 1) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(digits);
export const gapText = (fit: number, stored: number) => signed(fit - stored);

function niceStep(raw: number) {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  return [1, 2, 2.5, 5, 10].map(m => m * p).find(s => s >= raw) ?? 10 * p;
}

</script>

<script setup lang="ts">
import { computed } from "vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { Status } from "@src/ui/status";
import { CONFIRM_HALF_WIDTH } from "./records";

const props = defineProps<{ rows: readonly ResonanceRow[]; measuredEnd: number }>();
const hatchId = "f0-hatch-" + Math.random().toString(36).slice(2, 8);

const span = computed(() => resonanceSpan(props.rows));
const ticks = computed(() => {
  const { from, end, step } = span.value;
  const first = Math.ceil(from / step - 1e-9);
  return Array.from({ length: Math.floor(end / step + 1e-9) - first + 1 }, (_, i) => +((first + i) * step).toFixed(6));
});
const x = (hz: number) => 100 * (Math.max(span.value.from, Math.min(hz, span.value.end)) - span.value.from) / (span.value.end - span.value.from);
const beyond = (hz: number) => hz > span.value.end;
const below = (hz: number) => hz < span.value.from;
const onSpan = (hz: number) => !beyond(hz) && !below(hz);

const VERDICT: Record<AxisVerdict, { state: Status; text: string }> = {
  none: { state: "idle", text: "Nothing stored · writes the fit" },
  "no-evidence": { state: "idle", text: "No evidence: the study cannot bound f₀ · stored kept" },
  unconfirmed: { state: "idle", text: "Cannot confirm: interval wider than ±2% · stored kept" },
  consistent: { state: "ok", text: "Consistent with the stored record within ±2% · keeps it" },
  refines: { state: "ok", text: "Refines the stored record · writes the fit" },
  conflicts: { state: "decide", text: "Contradicts the stored record · choose Keep or Replace" },
  failed: { state: "fault", text: "Ladder failed · stored kept" },
};
const ANSWER: Record<AxisChoice, { mark: string; text: string }> = {
  keep: { mark: "◇", text: "Kept as stored" },
  replace: { mark: "→", text: "Replaced by the fit" },
};
/** An unanswered conflict waits on the operator. */
const deciding = (r: ResonanceRow) => r.verdict === "conflicts" && !r.choice;
const answer = (r: ResonanceRow) => r.verdict === "conflicts" && r.choice ? ANSWER[r.choice] : null;
const stateOf = (r: ResonanceRow): Status => r.verdict === null ? "idle"
  : r.verdict === "none" ? (r.provisional ? "warning" : "idle") : VERDICT[r.verdict].state;
const bandAt = (r: ResonanceRow) => r.fit?.value ?? r.stored;
const causeTitle = (r: ResonanceRow) => `Stored ${hz(r.stored!)} Hz lies outside the fitted interval ${hz(r.fit!.lo)}–${hz(r.fit!.hi)} Hz: ` +
  `the fit is ${gapText(r.fit!.value, r.stored!)} Hz (${signed(100 * (r.fit!.value / r.stored! - 1))}%) from it · choose Keep or Replace`;
const hz = (v: number) => v.toFixed(span.value.end - span.value.from < 40 ? 1 : 0);
const title = (r: ResonanceRow) => [
  r.name,
  r.fit ? `f₀ ${hz(r.fit.value)} Hz · interval ${hz(r.fit.lo)}–${hz(r.fit.hi)} Hz` : "No fit",
  r.stored !== null ? `stored ${hz(r.stored)} Hz · confirm band ±${100 * CONFIRM_HALF_WIDTH}%` : "Nothing stored",
  ...(r.verdict ? [VERDICT[r.verdict].text] : []),
  ...(answer(r) ? [answer(r)!.text] : []),
  ...(r.verdict === "conflicts" && r.fit && (r.fit.hi - r.fit.lo) / 2 > CONFIRM_HALF_WIDTH * r.fit.value
    ? [`its own interval is ±${(50 * (r.fit.hi - r.fit.lo) / r.fit.value).toFixed(0)}%, looser than the ±${100 * CONFIRM_HALF_WIDTH}% the planner needs`] : []),
  ...(r.verdict === "none" && r.provisional ? ["Provisional"] : []),
].join(" · ");
</script>

<template>
  <div class="strip" role="img" aria-label="Resonance interval per axis against the stored value">
    <div v-for="r in rows" :key="r.name" class="row" :class="{ decide: deciding(r) }" :title="title(r)">
      <span class="name" :style="{ color: r.color }">{{ r.name }}</span>
      <svg class="track" viewBox="0 0 100 12" preserveAspectRatio="none" aria-hidden="true">
        <line class="axis" x1="0" y1="6" x2="100" y2="6" />
        <defs>
          <pattern :id="hatchId" width="2" height="2" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="2" class="hatch" />
          </pattern>
        </defs>
        <!-- The width an interval may have to confirm, centred on the fit: a conflict is the stored ◇ outside the fit's own interval. -->
        <rect v-if="bandAt(r) !== null" class="confirm" :x="x(bandAt(r)! * (1 - CONFIRM_HALF_WIDTH))" y="0"
          :width="x(bandAt(r)! * (1 + CONFIRM_HALF_WIDTH)) - x(bandAt(r)! * (1 - CONFIRM_HALF_WIDTH))" height="12" />
        <line v-if="r.verdict === 'conflicts' && r.fit && r.stored !== null" class="gap" :x1="x(r.fit.value)" :x2="x(r.stored)" y1="6" y2="6" />
        <line v-if="onSpan(measuredEnd)" class="measured" :x1="x(measuredEnd)" :x2="x(measuredEnd)" y1="0" y2="12"><title>Highest measured frequency {{ hz(measuredEnd) }} Hz</title></line>
        <template v-if="r.fit">
          <rect :class="['bar', r.verdict, { provisional: r.verdict === 'none' && r.provisional }]" :x="x(r.fit.lo)" y="3"
            :width="Math.max(.4, x(r.fit.hi) - x(r.fit.lo))" height="6"
            :style="{ color: r.color, ...(r.verdict === 'no-evidence' ? { fill: `url(#${hatchId})` } : {}) }"><title>Fitted interval {{ hz(r.fit.lo) }}–{{ hz(r.fit.hi) }} Hz</title></rect>
          <path v-if="beyond(r.fit.hi)" :class="['open', r.verdict]" d="M97 1L100 6L97 11" :style="{ color: r.color }"><title>Interval runs past the scale</title></path>
          <path v-if="below(r.fit.lo)" :class="['open', r.verdict]" d="M3 1L0 6L3 11" :style="{ color: r.color }"><title>Interval runs past the scale</title></path>
          <line v-if="onSpan(r.fit.value)" :class="['value', r.verdict]" :x1="x(r.fit.value)" :x2="x(r.fit.value)" y1="1" y2="11"
            :style="{ color: r.color }"><title>Fitted f₀ {{ hz(r.fit.value) }} Hz</title></line>
        </template>
      </svg>
      <span v-if="r.stored !== null" class="stored" :title="`Stored f₀ ${hz(r.stored)} Hz`"
        :style="{ left: `calc(var(--name) + (100% - var(--name) - var(--glyph)) * ${x(r.stored) / 100})` }" />
      <span v-if="r.verdict === 'no-evidence'" class="none-mark hatch-mark" :title="VERDICT[r.verdict].text" />
      <span v-else-if="r.verdict === 'unconfirmed'" class="none-mark" :title="VERDICT[r.verdict].text">?</span>
      <span v-else-if="answer(r)" class="none-mark" :title="answer(r)!.text">{{ answer(r)!.mark }}</span>
      <span v-else-if="deciding(r) && r.fit && r.stored !== null" class="cause" :title="causeTitle(r)">⇄ {{ gapText(r.fit.value, r.stored) }}</span>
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
.strip { --name: 4ch; --glyph: 7ch; display: grid; gap: 2px; font-variant-numeric: tabular-nums; }
.row { position: relative; display: grid; grid-template-columns: var(--name) minmax(0, 1fr) var(--glyph); align-items: center;
  height: 14px; }
.name { font-weight: 600; white-space: nowrap; }
.track { width: 100%; height: 12px; display: block; }
.track * { vector-effect: non-scaling-stroke; }
.axis { stroke: var(--border-strong); stroke-width: 1px; }
.confirm { fill: var(--text-faint); opacity: .18; }
.decide .confirm { fill: var(--decide); opacity: .14; }
.measured { stroke: var(--text-muted); stroke-width: 1px; stroke-dasharray: 3 2; }
.bar { fill: currentColor; opacity: .45; stroke: currentColor; stroke-width: 1px; }
.decide .bar { fill: var(--decide); stroke: var(--decide); opacity: .6; }
.open { fill: none; stroke: currentColor; stroke-width: 1.5px; }
.decide .open { stroke: var(--decide); }
.bar.provisional { fill: var(--warn); stroke: var(--warn); stroke-dasharray: 3 2; opacity: .35; }
.value { stroke: currentColor; stroke-width: 2px; }
.bar.no-evidence { opacity: .3; stroke-dasharray: 2 2; }
.value.no-evidence, .open.no-evidence { opacity: .35; }
.hatch { stroke: currentColor; stroke-width: 1px; vector-effect: none; }
.none-mark { text-align: center; color: var(--text-muted); }
.hatch-mark { justify-self: center; inline-size: 9px; block-size: 9px; box-sizing: border-box; border: 1px solid currentColor;
  background: repeating-linear-gradient(45deg, currentColor 0 1px, transparent 1px 3px); }
.stored { position: absolute; top: 50%; width: 8px; height: 8px; margin: -4px 0 0 -4px; transform: rotate(45deg);
  border: 1.5px solid var(--text-bright); background: var(--bg-canvas); pointer-events: none; }
.decide .stored { border-color: var(--decide); }
.gap { stroke: var(--decide); stroke-width: 1px; }
.cause { color: var(--decide); white-space: nowrap; text-align: right; font-size: var(--fs-xs); }
.hidden { visibility: hidden; }
.ticks { height: 12px; color: var(--text-muted); font-size: var(--fs-xs); }
.labels { position: relative; height: 12px; }
.labels > span { position: absolute; transform: translateX(-50%); }
.unit { text-align: right; }
</style>
