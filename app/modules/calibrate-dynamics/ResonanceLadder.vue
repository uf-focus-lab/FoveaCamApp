<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { Record2 } from "./contract";
import { LADDER_MIN_PX, ladderShape, type LadderAxis, type LadderTone } from "./resonance";
import { ROLE } from "@lib/camera-config";
import { AXIS_COLOR, stepFrame, type DynamicsSession } from "./step-frame";
import { LIVE_AXES, type LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; ladder: readonly LadderAxis[]; eyes: readonly LiveEye[];
  stored: Partial<Record<LiveEye, Record2>> | null; thumbs: Record<string, (number | null)[]>;
  /** The panel the Fit row pointed at, e.g. "RX". */
  focus?: string | null }>();

/** Every panel shares the frequency axis and the gain axis. */
const X0 = 195, X1 = 360;
const x = (hz: number) => 100 * (hz - X0) / (X1 - X0);
const TICKS = [200, 250, 300, 350];
const SLOTS = [{ name: "lowest tone", short: "lo" }, { name: "tone nearest the peak", short: "pk" }, { name: "highest coarse tone", short: "hi" }] as const;
/** The streak shown: the tone nearest the peak swings widest. */
const PEAK_SLOT = 1;
const STATE_NOTE: Record<LadderTone["state"], string> = { ok: "", faint: ` · under ${LADDER_MIN_PX} px: not fitted`,
  refused: " · the planner refused it", aliased: " · aliased with the LED PWM", lost: " · no frame arrived",
  pinned: " · read at a bound: not fitted", unsteady: " · frames disagree: not fitted" };
const boundedValue = (b: unknown) => typeof b === "number" ? b : (b as { value: number } | undefined)?.value;
const gainOf = (t: LadderTone) => t.amplitudePx !== null && t.ampV > 0 ? t.amplitudePx / t.ampV : null;

const axes = computed(() => props.eyes.flatMap(eye => LIVE_AXES.map(axis => ({ eye, axis,
  l: props.ladder.find(a => a.eye === eye && a.axis === axis) ?? null }))));
/** The gain axis: the fitted curves' peaks, else the steady tones'; reads above it are clipped. */
const top = computed(() => {
  const fits = axes.value.flatMap(({ l }) => l?.fit && !l.fit.failed ? [l.fit.gainPxV * ladderShape(l.fit.resonanceHz.value, l.fit.resonanceHz.value, l.fit.q.value)] : []);
  const steady = axes.value.flatMap(({ l }) => (l?.tones ?? []).filter(t => t.state === "ok").flatMap(t => gainOf(t) ?? []));
  return Math.max(1e-6, ...(fits.length ? fits : steady)) * 1.15;
});
const y = (v: number) => 96 - 90 * Math.min(1, Math.max(0, v / top.value));
const yTicks = computed(() => {
  const step = [1, 2, 5, 10, 20, 50, 100, 200].find(s => top.value / s <= 4) ?? 500;
  return Array.from({ length: Math.floor(top.value / step) }, (_, i) => (i + 1) * step);
});

const cells = computed(() => axes.value.map(({ eye, axis, l }, index) => {
  const tones = l?.tones ?? [];
  const fit = l?.fit && !l.fit.failed ? l.fit : null;
  const curve = fit ? Array.from({ length: 121 }, (_, i) => {
    const hz = X0 + (X1 - X0) * i / 120;
    return `${x(hz)},${y(fit.gainPxV * ladderShape(hz, fit.resonanceHz.value, fit.q.value))}`;
  }).join(" ") : "";
  const storedHz = boundedValue(props.stored?.[eye]?.[axis]?.resonanceHz) ?? null;
  const points = tones.map(t => {
    const value = gainOf(t), err = t.sdPx !== null && t.ampV > 0 ? t.sdPx / t.ampV : 0;
    const clipped = value !== null && value > top.value;
    return { t, cx: x(t.hz), cy: value === null ? 96 : y(value), lo: value === null ? 96 : y(value - err), hi: value === null ? 96 : y(value + err),
      clipped, title: `${t.hz} Hz · ${t.ampV.toFixed(2)} V` + (t.amplitudePx !== null ? ` · ${t.amplitudePx.toFixed(2)} px over ${t.frames} frames` : "") +
        (value !== null ? ` · ${value.toFixed(2)} px/V` : "") + (clipped ? " · above the scale" : "") + STATE_NOTE[t.state] };
  });
  const failed = l?.fit?.failed ?? null;
  const state = l?.issue || failed ? "fault" as const : fit ? (fit.qEdge || fit.f0Edge ? "warning" as const : "ok" as const)
    : tones.length ? "pending" as const : "idle" as const;
  const title = failed ? "Ladder failed: " + failed : l?.issue ?? (fit
    ? `f₀ ${fit.resonanceHz.min.toFixed(1)}–${fit.resonanceHz.max.toFixed(1)} Hz · Q ${fit.q.min.toFixed(1)}–${fit.q.max.toFixed(1)}` +
      ` · gain ${fit.gainPxV.toFixed(1)} px/V · χ² ${fit.chi2.toFixed(0)}/${fit.dof}` + (fit.qEdge ? " · Q at its search edge" : "") +
      (fit.f0Edge ? " · f₀ at the searched span's edge" : "") + (l?.pulses ? ` · ${l.pulses} pulses at ${l.gainDb?.toFixed(1)} dB` : "")
    : "Resonance ladder");
  const thumbs = (props.thumbs[eye + axis] ?? [null, null, null]).map((hz, slot) => ({ slot, hz, ...SLOTS[slot],
    mat: hz === null ? null : stepFrame(props.session, `res${eye}${axis}${slot}`) })).filter(t => t.slot === PEAK_SLOT);
  // The failure's measure, short: "χ²/dof 32" or "f₀ not straddled".
  const cause = failed ? failed.match(/^χ²\/dof \d+/)?.[0] ?? (/straddle/.test(failed) ? "fine tones miss f₀" : "failed") : l?.issue ? "no fit" : "";
  const storedOff = !!fit && storedHz !== null && (storedHz < fit.resonanceHz.min || storedHz > fit.resonanceHz.max);
  const storedTitle = storedHz === null ? "Nothing stored"
    : `Stored f₀ ${storedHz.toFixed(1)} Hz` + (storedOff ? ` · outside the fitted ${fit!.resonanceHz.min.toFixed(1)}–${fit!.resonanceHz.max.toFixed(1)} Hz` : "");
  return { key: eye + axis, name: `${eye} ${axis.toUpperCase()}`, eyeName: ROLE[eye], color: AXIS_COLOR[eye][axis], fit, failed, cause, points,
    state, title, curve, bottom: index >= axes.value.length - LIVE_AXES.length, left: index % LIVE_AXES.length === 0,
    band: fit && { x: x(fit.resonanceHz.min), width: Math.max(0.4, x(fit.resonanceHz.max) - x(fit.resonanceHz.min)) },
    peak: fit ? x(fit.resonanceHz.value) : null,
    stored: storedHz !== null && storedHz >= X0 && storedHz <= X1 ? { x: x(storedHz), hz: storedHz } : null,
    storedHz, storedOff, storedTitle, thumbs };
}));
/** Labels at the plot's ends stay inside it. */
const tickStyle = (hz: number) => ({ left: x(hz) + "%", transform: x(hz) > 92 ? "translateX(-100%)" : x(hz) < 8 ? "none" : "translateX(-50%)" });
</script>

<template>
  <section class="ladder" :class="`rows${eyes.length}`" aria-label="Resonance ladder">
    <figure v-for="c in cells" :key="c.key" :id="`ladder-${c.key}`" :class="{ failed: c.failed, focused: focus === c.key }">
      <figcaption>
        <strong :style="{ color: c.color }">{{ c.name }}</strong>
        <StateGlyph :state="c.state" :title="c.title" :size="12" />
        <span class="readout" :class="{ failed: c.failed }" :title="c.title">f₀ {{ c.fit ? c.fit.resonanceHz.value.toFixed(1) : '—' }}</span>
        <span :class="['readout', { edge: c.fit?.qEdge, failed: c.failed }]" :title="c.title">Q {{ c.fit ? c.fit.q.value.toFixed(1) : '—' }}{{ c.fit?.qEdge ? '⇥' : '' }}</span>
        <span :class="['readout', c.storedOff ? 'decide' : 'muted']" :title="c.storedTitle">◇ {{ c.storedHz !== null ? c.storedHz.toFixed(1) : '—' }}</span>
        <span v-if="c.failed" class="cause" :title="c.title">{{ c.cause }}</span>
      </figcaption>
      <div class="plot">
        <div class="y-axis" :class="{ hidden: !c.left }" title="Gain, px/V">
          <span v-for="v in yTicks" :key="v" :style="{ top: y(v) + '%' }">{{ v }}</span>
        </div>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" :aria-label="`${c.name} response, ${X0}–${X1} Hz`">
          <title>{{ c.title }}</title>
          <line v-for="t in TICKS" :key="t" class="grid" :x1="x(t)" :x2="x(t)" y1="4" y2="96" />
          <line v-for="v in yTicks" :key="'y' + v" class="grid" x1="0" x2="100" :y1="y(v)" :y2="y(v)" />
          <rect v-if="c.band" class="band" :x="c.band.x" y="4" :width="c.band.width" height="92" :style="{ fill: c.color }" />
          <line v-if="c.stored" :class="['stored', { decide: c.storedOff }]" :x1="c.stored.x" :x2="c.stored.x" y1="4" y2="96"><title>{{ c.storedTitle }}</title></line>
          <polyline v-if="c.curve" class="fit" :points="c.curve" :style="{ stroke: c.color }" />
          <line v-if="c.peak !== null" class="peak" :x1="c.peak" :x2="c.peak" y1="4" y2="96" :style="{ stroke: c.color }" />
          <g v-for="(p, i) in c.points" :key="i" :class="['tone', p.t.state, { fine: p.t.fine }]" :style="{ color: c.color }">
            <title>{{ p.title }}</title>
            <line v-if="p.t.state === 'ok' && !p.clipped" class="err" :x1="p.cx" :x2="p.cx" :y1="p.lo" :y2="p.hi" />
            <path v-if="p.t.state === 'refused'" :d="`M${p.cx - 1.2} 92l2.4 2.4m0 -2.4l-2.4 2.4`" class="cross" />
            <path v-else-if="p.t.state === 'aliased' || p.t.state === 'lost'" :d="`M${p.cx} 90v6`" class="tick" />
            <path v-else-if="p.clipped" :d="`M${p.cx - 1.4} 7.5L${p.cx + 1.4} 7.5L${p.cx} 4.5Z`" class="clip" />
            <circle v-else :cx="p.cx" :cy="p.cy" r="1.1" />
          </g>
        </svg>
        <div class="thumb-labels">
          <span v-for="t in c.thumbs" :key="t.slot" :class="{ peak: t.slot === 1 }" :title="t.hz === null ? `Streak at the ${t.name}` : `${t.hz} Hz, the ${t.name}`">
            {{ t.short }}<b>{{ t.hz ?? '—' }}</b></span>
        </div>
        <div class="thumbs">
          <div v-for="t in c.thumbs" :key="t.slot" class="thumb"
            :title="t.hz === null ? `Streak at the ${t.name}` : `${c.eyeName}: streak at ${t.hz} Hz, the ${t.name} · cropped to the streak, stretched to its own range`">
            <FrameView v-if="t.mat" class="frame" :mat="t.mat" :fullscreen="false" :info="false" flush />
          </div>
        </div>
        <span />
        <div class="x-axis" :class="{ hidden: !c.bottom }"><span v-for="(t, i) in TICKS" :key="t" :class="{ inner: i && i < TICKS.length - 1 }" :style="tickStyle(t)">{{ t }}</span></div>
      </div>
    </figure>
  </section>
</template>

<style scoped>
.ladder { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sp-4) var(--sp-8); min-height: 0; height: 100%; }
.rows1 { grid-template-rows: minmax(0, 1fr); }
.rows2 { grid-template-rows: repeat(2, minmax(0, 1fr)); }
.hidden { visibility: hidden; }
figure { margin: 0; display: grid; grid-template-rows: auto minmax(0, 1fr); gap: var(--sp-2); min-width: 0; min-height: 0; }
figcaption { display: flex; gap: var(--sp-6); align-items: center; white-space: nowrap; overflow: hidden; font-variant-numeric: tabular-nums; }
.readout { min-width: 7ch; }
.readout.muted { color: var(--text-muted); }
.readout.decide { color: var(--decide); }
.readout.edge { color: var(--warn); }
.readout.failed { color: var(--danger-text); text-decoration: line-through; }
.cause { color: var(--danger-text); }
figure { outline: 1px solid transparent; outline-offset: 1px; }
figure.failed { outline-color: color-mix(in srgb, var(--danger-text) 55%, transparent); }
figure.focused { outline: 2px solid var(--danger-text); }
.plot { container-type: inline-size; display: grid; grid-template-columns: 3ch minmax(0, 1fr) auto auto; grid-template-rows: minmax(0, 1fr) var(--h-table-row); column-gap: var(--sp-4); min-height: 0; }
.y-axis { position: relative; font-size: var(--fs-xs); color: var(--text-muted); text-align: right; }
.y-axis span { position: absolute; right: 0; transform: translateY(-50%); }
svg { width: 100%; height: 100%; min-height: 0; overflow: visible; }
.grid { stroke: var(--border); stroke-width: 0.3; vector-effect: non-scaling-stroke; }
.band { opacity: 0.18; }
.stored { stroke: var(--text-muted); stroke-dasharray: 3 2; stroke-width: 1; vector-effect: non-scaling-stroke; }
.stored.decide { stroke: var(--decide); stroke-width: 1.5; }
.fit { fill: none; stroke-width: 1.2; vector-effect: non-scaling-stroke; }
.peak { stroke-width: 1; vector-effect: non-scaling-stroke; }
.tone circle { fill: currentColor; }
.tone.fine circle { fill: none; stroke: currentColor; stroke-width: 0.6; }
.tone.faint circle, .tone.pinned circle, .tone.unsteady circle { fill: none; stroke: var(--text-muted); stroke-width: 0.6; }
.err { stroke: currentColor; stroke-width: 0.8; vector-effect: non-scaling-stroke; }
.cross { stroke: var(--danger-text); stroke-width: 1.2; vector-effect: non-scaling-stroke; }
.tick { stroke: var(--text-muted); stroke-width: 1; vector-effect: non-scaling-stroke; }
.clip { fill: var(--warn); }
.x-axis { position: relative; font-size: var(--fs-xs); color: var(--text-muted); grid-column: 2; }
@container (width < 380px) { .inner { display: none; } }
.x-axis span { position: absolute; white-space: nowrap; }
/* The streak at the peak, one 4:3 frame the plot's height, its label to the left. */
.thumb-labels, .thumbs { display: grid; grid-template-rows: minmax(0, 1fr); min-height: 0; height: 100%; }
.thumbs { aspect-ratio: 4 / 3; }
.thumb-labels span { display: flex; flex-direction: column; justify-content: center; align-items: flex-end; font-size: var(--fs-xs);
  line-height: 1.15; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.thumb-labels b { font-weight: var(--fw-text); color: var(--text-strong); }
.thumb-labels .peak b { font-weight: var(--fw-strong); }
.thumb { position: relative; min-height: 0; background: var(--bg-canvas); }
.thumb .frame { position: absolute; inset: 0; width: 100% !important; height: 100% !important; margin: 0 !important; }
</style>
