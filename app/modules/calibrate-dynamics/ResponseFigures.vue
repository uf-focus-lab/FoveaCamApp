<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { DynamicsResult } from "./contract";
import type { ScanCell } from "./procedure";
import { BASELINE_FILTER_HZ, CORNER_PER_SETTING, magnitude, response, unwrappedLag, type PlantAxis } from "./plant";
import ResponsePlot from "./ResponsePlot.vue";
import ResonanceStrip, { gapText, type ResonanceRow } from "./ResonanceStrip.vue";
import { Q_SEARCH, RESONANCE_SEARCH_HZ, type AxisChoices } from "./records";
import { AXIS_COLOR } from "./step-frame";
import { LIVE_AXES, type ChannelFit, type LiveEye, type ToneFit } from "./study";

const props = defineProps<{
  eyes: readonly LiveEye[];
  tones: readonly ToneFit[];
  /** The highest frequency the study measures: the axes stand from the first tone on. */
  highest: number;
  result: DynamicsResult | null;
  /** Draws the fitted curves and each axis's resonance interval against the stored value. */
  fit?: boolean;
  /** Scan cells: a rejected cell's tones are not drawn. */
  cells?: readonly ScanCell[];
  /** The operator's Keep or Replace per conflicting axis. */
  choices?: AxisChoices;
}>();
const rejected = (t: ToneFit) => !!props.cells?.some(c => c.state === "rejected" && c.eye === t.eye && c.axis === t.axis &&
  c.frequencyHz === t.frequencyHz);
const filterHz = BASELINE_FILTER_HZ * CORNER_PER_SETTING;
const highestHz = computed(() => Math.max(10, ...props.tones.map(t => t.frequencyHz)));
const end = computed(() => Math.max(props.highest, highestHz.value) * 1.1);
/** The lag passes half a turn between the quick study's last tone and the response study's. */
const lagRange = computed(() => [0, end.value > 100 ? 360 : 180] as const);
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

const series = computed(() => props.eyes.flatMap(eye => LIVE_AXES.map(axis => {
  const rows = props.tones.filter(t => t.eye === eye && t.axis === axis && !rejected(t)).sort((a, b) => a.frequencyHz - b.frequencyHz);
  const fit = props.result?.channels.find(c => c.eye === eye && c.axis === axis);
  const scale = fit?.gainPxV ?? (rows.find(t => t.h) ? magnitude(rows.find(t => t.h)!.h!) : 1);
  const plant = fit && { resonanceHz: fit.resonanceHz.value, q: fit.q.value, delayUs: fit.delayUs.value, filterCornerHz: filterHz };
  const lag = unwrappedLag(rows);
  const name = eye + " " + axis.toUpperCase();
  const color = AXIS_COLOR[eye][axis];
  const lagLine = plant ? lagCurve(plant) : [];
  const records = props.result?.records[eye];
  const stored = records?.stored?.[axis].resonanceHz;
  const verdict = fit ? records?.axes?.[axis].verdict ?? "none" : null;
  const provisional = !!fit && (fit.provisional || !!records?.provisional);
  const failed = props.result?.status === "rejected";
  const choice = verdict === "conflicts" ? props.choices?.[eye]?.[axis] ?? null : null;
  return {
    name, color, fit, verdict, provisional, failed, choice, bounds: fit ? boundsOf(fit) : {},
    attention: failed && fit ? "fault" as const : verdict === "conflicts" && !choice ? "decide" as const
      : verdict === "none" && provisional ? "warning" as const : null,
    stored: stored === undefined ? null : typeof stored === "number" ? stored : stored.value,
    gain: { name, color,
      dots: rows.flatMap(t => [
        ...(t.h && magnitude(t.h) > 0 ? [{ x: t.frequencyHz, y: magnitude(t.h) / scale, title: t.frequencyHz + " Hz · " + t.flashes + " flashes" }] : []),
        ...(t.ringPxV !== null && t.ringPxV > 0 ? [{ x: t.frequencyHz, y: t.ringPxV / scale, title: t.frequencyHz + " Hz · ring" }] : []),
      ]),
      hollow: eye === "R",
      line: plant ? grid.value.map(f => ({ x: f, y: magnitude(response(plant, f)) })) : [] },
    phase: { name, color,
      dots: rows.flatMap((t, i) => lag[i] === null ? [] : [{ x: t.frequencyHz, y: lag[i]! * 180 / Math.PI }]),
      line: lagLine.map((y, i) => ({ x: grid.value[i], y })), hollow: eye === "R" },
  };
})));
const resonances = computed<ResonanceRow[]>(() => series.value.map(s => ({ name: s.name, color: s.color, stored: s.stored,
  verdict: s.verdict, provisional: s.provisional, choice: s.choice, fit: s.fit && !s.failed ? { lo: s.fit.resonanceHz.min ?? s.fit.resonanceHz.value, value: s.fit.resonanceHz.value,
    hi: s.fit.resonanceHz.max ?? s.fit.resonanceHz.value } : null })));
const bound = (b: { value: number; min?: number; max?: number }, digits = 0) => b.value.toFixed(digits);
/** A fitted value on the edge of its search range or bound: a limit of the search, not a measurement. */
const DELAY_BOUND_US = 1, EDGE = 1.02;
type Bounds = Partial<Record<"resonanceHz" | "q" | "delayUs", string>>;
function boundsOf(fit: ChannelFit): Bounds {
  const out: Bounds = {};
  const edge = (b: { min?: number; max?: number; value: number }, [lo, hi]: readonly [number, number]) =>
    (b.min ?? b.value) <= lo * EDGE || (b.max ?? b.value) >= hi / EDGE;
  if (edge(fit.resonanceHz, RESONANCE_SEARCH_HZ)) out.resonanceHz = `at the search edge (${RESONANCE_SEARCH_HZ.join("–")} Hz)`;
  if (edge(fit.q, Q_SEARCH)) out.q = `at the search edge (${Q_SEARCH.join("–")})`;
  if (fit.delayUs.value <= DELAY_BOUND_US) out.delayUs = `not measured: the fit sits at its zero bound (${fit.delayUs.value.toFixed(1)} µs)`;
  return out;
}
/** A delay on its zero bound is no measurement: it shows as one. */
const unmeasured = (s: { bounds: Bounds }, key: keyof Bounds) => key === "delayUs" && !!s.bounds.delayUs;
const cellTitle = (s: { fit?: ChannelFit; failed: boolean; bounds: Bounds }, key: keyof Bounds, digits: number) =>
  s.fit && [interval(s.fit[key], digits), s.bounds[key], s.failed ? "Fit failed: not a measurement" : ""].filter(Boolean).join(" · ");
const ANSWER = { keep: { mark: "◇", title: "Conflict answered: the stored axis is kept" },
  replace: { mark: "→", title: "Conflict answered: the stored axis is replaced by the fit" } } as const;
const attentionTitle = (state: "fault" | "warning" | "decide" | null) => [props.result?.status === "rejected"
  ? "Fit failed: these values are not a measurement"
  : state === "decide"
  ? "Conflicts with the stored record: the stored f₀ lies outside the measured interval · choose Keep or Replace"
  : "Provisional: an interval reaches the search edge, spans more than a fifth of its value, or rings and flashes disagree",
  ...(props.result?.issues ?? [])].join("\n");
const interval = (b: { value: number; min?: number; max?: number }, digits = 0) =>
  (b.min ?? b.value).toFixed(digits) + " – " + (b.max ?? b.value).toFixed(digits);
</script>

<template>
  <section class="analysis" :class="{ fit }" aria-label="Measured mirror response">
    <div v-if="fit" class="fitted">
      <slot />
      <div class="axes">
      <header><strong title="Resonance per axis · bar: fitted interval · thick tick: fitted f₀ · ◇ stored · shaded: the fitted interval, which a stored ◇ outside conflicts with · violet line: an open conflict's gap, fit to ◇ · dashed line: highest measured frequency · › interval runs past the scale · hatched: no evidence">f₀</strong></header>
      <ResonanceStrip :rows="resonances" :measured-end="highestHz" />
    <table>
      <thead><tr><th /><th title="Resonance (Hz)">f₀</th><th title="Quality factor">Q</th><th title="Delay (µs)">τ</th><th /></tr></thead>
      <tbody>
        <tr v-for="s in series" :key="s.name" :class="s.attention">
          <th :style="{ color: s.color }">{{ s.name }}</th>
          <td v-for="[key, digits] in ([['resonanceHz', 0], ['q', 1], ['delayUs', 0]] as const)" :key="key"
            :class="{ edge: s.bounds[key] && !unmeasured(s, key), unmeasured: unmeasured(s, key), failed: s.failed, decide: key === 'resonanceHz' && s.attention === 'decide' }"
            :title="cellTitle(s, key, digits)">{{ s.fit && !unmeasured(s, key) ? bound(s.fit[key], digits) : '—' }}<span
            class="edge-mark" :class="{ hidden: !s.bounds[key] || unmeasured(s, key) }">⇥</span></td>
          <td class="state"><span v-if="s.choice" class="answer" :title="ANSWER[s.choice].title">{{ ANSWER[s.choice].mark }}</span><span
            v-else-if="s.attention === 'decide' && s.fit && s.stored !== null" class="cause" :title="attentionTitle(s.attention)">⇄ {{
            gapText(s.fit.resonanceHz.value, s.stored) }}</span><StateGlyph v-else
            :class="{ hidden: !s.attention }" :state="s.attention ?? 'warning'" :title="attentionTitle(s.attention)" :size="12" /></td>
        </tr>
      </tbody>
    </table>
      </div>
    </div>
    <div class="plots">
      <header><strong title="Gain relative to rest">|H|</strong></header>
      <ResponsePlot title="Gain against drive frequency (Hz)" :end="end" x-unit="Hz" :include="[0, 1]" :series="series.map(s => s.gain)" />
      <header><strong title="Phase lag (°)">∠</strong></header>
      <ResponsePlot title="Phase lag against drive frequency (Hz)" :end="end" x-unit="Hz" y-unit="°" :y-steps="[15, 30, 45, 90, 180, 360]"
        :include="lagRange" :series="series.map(s => s.phase)" />
    </div>
  </section>
</template>

<style scoped>
.analysis { height: 100%; min-width: 0; min-height: 0; }
.analysis.fit { display: contents; }
.plots { display: grid; grid-template-rows: auto minmax(calc(2 * var(--h-caption)), 1fr) auto minmax(calc(2 * var(--h-caption)), 1fr); gap: var(--sp-6); height: 100%; min-width: 0; min-height: 0; }
/* The grid as high as beside the ladder; the strip and the table always show every row. */
.fitted { display: grid; grid-template-rows: minmax(0, 2fr) minmax(0, 3fr); gap: var(--sp-8); min-width: 0; min-height: 0; }
@media (max-width: 1000px) { .fitted { grid-template-rows: var(--grid) auto; } }
.axes { display: grid; align-content: start; gap: var(--sp-6); min-width: 0; }
header { display: flex; gap: var(--sp-4); align-items: center; }
thead th { color: var(--text-muted); font-weight: var(--fw-text); }
table { width: 100%; border-collapse: collapse; text-align: right; font-variant-numeric: tabular-nums; }
th, td { padding: 0 var(--sp-4); line-height: var(--h-table-row); border-bottom: 1px solid var(--border); white-space: nowrap; }
th:first-child { text-align: left; }
.warning td { color: var(--warn); }
.fault td { color: var(--danger-text); }
td.edge { color: var(--warn); }
td.decide { color: var(--decide); }
td.failed { color: var(--danger-text); text-decoration: line-through; }
.edge-mark { font-size: var(--fs-label); margin-left: 1px; }
/* An unmeasured value is no warning: it reads as absent. */
tr td.unmeasured { color: var(--text-muted); }
td.state { width: 7ch; }
.cause { color: var(--decide); font-size: var(--fs-label); }
.answer { display: inline-block; inline-size: 12px; text-align: center; color: var(--text-muted); }
.hidden { visibility: hidden; }
</style>
