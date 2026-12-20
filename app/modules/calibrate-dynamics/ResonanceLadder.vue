<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { Record2 } from "./contract";
import { LADDER, LADDER_MIN_PX, ladderShape, type LadderAxis, type LadderTone } from "./resonance";
import { AXIS_COLOR, EYE_NAME, stepFrame, type DynamicsSession } from "./step-frame";
import { LIVE_AXES, type LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; ladder: readonly LadderAxis[]; eyes: readonly LiveEye[];
  stored: Partial<Record<LiveEye, Record2>> | null; thumbs: Record<string, (number | null)[]> }>();

const X0 = 195, X1 = 350;
const x = (hz: number) => 100 * (hz - X0) / (X1 - X0);
const SLOTS = ["lowest tone", "coarse peak", "highest coarse tone"] as const;
const boundedValue = (b: unknown) => typeof b === "number" ? b : (b as { value: number } | undefined)?.value;

const cells = computed(() => props.eyes.flatMap(eye => LIVE_AXES.map(axis => {
  const l = props.ladder.find(a => a.eye === eye && a.axis === axis);
  const tones = l?.tones ?? [];
  const h = (t: LadderTone) => t.amplitudePx !== null && t.ampV > 0 ? t.amplitudePx / t.ampV : null;
  const fit = l?.fit ?? null;
  const curve = fit ? Array.from({ length: 121 }, (_, i) => {
    const hz = X0 + (X1 - X0) * i / 120;
    return { hz, h: fit.gainPxV * ladderShape(hz, fit.resonanceHz.value, fit.q.value) };
  }) : [];
  const top = Math.max(1e-6, ...tones.map(t => (h(t) ?? 0) + (t.sdPx ?? 0) / Math.max(t.ampV, 1e-6)), ...curve.map(p => p.h)) * 1.08;
  const y = (v: number) => 96 - 90 * Math.min(1, v / top);
  const storedHz = boundedValue(props.stored?.[eye]?.[axis]?.resonanceHz) ?? null;
  const points = tones.map(t => {
    const value = h(t), err = t.sdPx !== null && t.ampV > 0 ? t.sdPx / t.ampV : 0;
    return { t, cx: x(t.hz), cy: value === null ? 96 : y(value), lo: value === null ? 96 : y(value - err), hi: value === null ? 96 : y(value + err),
      title: `${t.hz} Hz · ${t.ampV.toFixed(2)} V` + (t.amplitudePx !== null ? ` · ${t.amplitudePx.toFixed(2)} px over ${t.frames} frames` : "") +
        (value !== null ? ` · ${value.toFixed(2)} px/V` : "") +
        ({ ok: "", faint: ` · under ${LADDER_MIN_PX} px: not fitted`, refused: " · the planner refused it", aliased: " · aliased with the LED PWM", lost: " · no frame arrived", pinned: " · read at a bound: not fitted", unsteady: " · frames disagree: not fitted" })[t.state] };
  });
  const state = l?.issue ? "fault" as const : fit ? (fit.qEdge || fit.f0Edge ? "warning" as const : "ok" as const) : tones.length ? "pending" as const : "idle" as const;
  const title = l?.issue ?? (fit
    ? `f₀ ${fit.resonanceHz.min.toFixed(1)}–${fit.resonanceHz.max.toFixed(1)} Hz · Q ${fit.q.min.toFixed(1)}–${fit.q.max.toFixed(1)}` +
      ` · gain ${fit.gainPxV.toFixed(1)} px/V · χ² ${fit.chi2.toFixed(0)}/${fit.dof}` + (fit.qEdge ? " · Q at its search edge" : "") +
      (fit.f0Edge ? " · f₀ at the searched span's edge" : "") + (l?.pulses ? ` · ${l.pulses} pulses at ${l.gainDb?.toFixed(1)} dB` : "")
    : "Resonance ladder");
  const thumbs = (props.thumbs[eye + axis] ?? [null, null, null]).map((hz, slot) => ({ slot, hz,
    mat: hz === null ? null : stepFrame(props.session, `res${eye}${axis}${slot}`) }));
  return { key: eye + axis, name: `${eye} ${axis.toUpperCase()}`, eyeName: EYE_NAME[eye], color: AXIS_COLOR[eye][axis], fit, points, state, title,
    curve: curve.map(p => `${x(p.hz)},${y(p.h)}`).join(" "),
    band: fit && { x: x(fit.resonanceHz.min), width: Math.max(0.4, x(fit.resonanceHz.max) - x(fit.resonanceHz.min)) },
    peak: fit && x(fit.resonanceHz.value), stored: storedHz !== null && storedHz >= X0 && storedHz <= X1 ? { x: x(storedHz), hz: storedHz } : null,
    thumbs };
})));
const ticks = [200, 250, 300, 350];
</script>

<template>
  <section class="ladder" aria-label="Resonance ladder">
    <figure v-for="c in cells" :key="c.key">
      <figcaption>
        <strong :style="{ color: c.color }">{{ c.name }}</strong>
        <StateGlyph :state="c.state" :title="c.title" :size="12" />
        <span class="readout" :title="c.title">f₀ {{ c.fit ? c.fit.resonanceHz.value.toFixed(1) : '—' }}</span>
        <span :class="['readout', { edge: c.fit?.qEdge }]" :title="c.title">Q {{ c.fit ? c.fit.q.value.toFixed(1) : '—' }}{{ c.fit?.qEdge ? '⇥' : '' }}</span>
        <span class="readout muted" :title="c.stored ? `Stored f₀ ${c.stored.hz.toFixed(1)} Hz` : 'Nothing stored'">◇ {{ c.stored ? c.stored.hz.toFixed(1) : '—' }}</span>
      </figcaption>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" :aria-label="`${c.name} response, ${LADDER.coarseHz[0]}–350 Hz`">
        <title>{{ c.title }}</title>
        <line v-for="t in ticks" :key="t" class="grid" :x1="x(t)" :x2="x(t)" y1="4" y2="96" />
        <rect v-if="c.band" class="band" :x="c.band.x" y="4" :width="c.band.width" height="92" :style="{ fill: c.color }" />
        <line v-if="c.stored" class="stored" :x1="c.stored.x" :x2="c.stored.x" y1="4" y2="96"><title>Stored f₀ {{ c.stored.hz.toFixed(1) }} Hz</title></line>
        <polyline v-if="c.curve" class="fit" :points="c.curve" :style="{ stroke: c.color }" />
        <line v-if="c.peak !== null && c.peak !== undefined" class="peak" :x1="c.peak" :x2="c.peak" y1="4" y2="96" :style="{ stroke: c.color }" />
        <g v-for="(p, i) in c.points" :key="i" :class="['tone', p.t.state, { fine: p.t.fine }]" :style="{ color: c.color }">
          <title>{{ p.title }}</title>
          <line v-if="p.t.state === 'ok'" class="err" :x1="p.cx" :x2="p.cx" :y1="p.lo" :y2="p.hi" />
          <path v-if="p.t.state === 'refused'" :d="`M${p.cx - 1.2} 92l2.4 2.4m0 -2.4l-2.4 2.4`" class="cross" />
          <path v-else-if="p.t.state === 'aliased' || p.t.state === 'lost'" :d="`M${p.cx} 90v6`" class="tick" />
          <circle v-else :cx="p.cx" :cy="p.cy" r="1.1" />
        </g>
      </svg>
      <div class="axis"><span v-for="t in ticks" :key="t" :style="{ left: x(t) + '%' }">{{ t }}</span></div>
      <div class="thumbs">
        <FrameView v-for="t in c.thumbs" :key="t.slot" class="thumb" :mat="t.mat" :fullscreen="false" :overlay="false"
          :title="t.hz === null ? `Streak at the ${SLOTS[t.slot]}` : `${c.eyeName} streak at ${t.hz} Hz, the ${SLOTS[t.slot]}`" />
      </div>
    </figure>
  </section>
</template>

<style scoped>
.ladder { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; min-height: 0; }
figure { margin: 0; display: grid; grid-template-rows: auto minmax(60px, 1fr) auto auto; gap: 2px; min-width: 0; }
figcaption { display: flex; gap: 6px; align-items: center; white-space: nowrap; font-variant-numeric: tabular-nums; }
.readout { min-width: 7ch; }
.readout.muted { color: var(--text-muted); }
.readout.edge { color: var(--warn); }
svg { width: 100%; height: 100%; min-height: 60px; overflow: visible; }
.grid { stroke: var(--border); stroke-width: 0.3; vector-effect: non-scaling-stroke; }
.band { opacity: 0.18; }
.stored { stroke: var(--text-muted); stroke-dasharray: 3 2; stroke-width: 1; vector-effect: non-scaling-stroke; }
.fit { fill: none; stroke-width: 1.2; vector-effect: non-scaling-stroke; }
.peak { stroke-width: 1; vector-effect: non-scaling-stroke; }
.tone circle { fill: currentColor; }
.tone.fine circle { fill: none; stroke: currentColor; stroke-width: 0.6; }
.tone.faint circle { fill: none; stroke: var(--text-muted); stroke-width: 0.6; }
.err { stroke: currentColor; stroke-width: 0.8; vector-effect: non-scaling-stroke; }
.cross { stroke: var(--danger-text); stroke-width: 1.2; vector-effect: non-scaling-stroke; }
.tick { stroke: var(--text-muted); stroke-width: 1; vector-effect: non-scaling-stroke; }
.axis { position: relative; height: 12px; font-size: 10px; color: var(--text-muted); }
.axis span { position: absolute; transform: translateX(-50%); }
.thumbs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; }
.thumb { aspect-ratio: 1; min-width: 0; }
</style>
