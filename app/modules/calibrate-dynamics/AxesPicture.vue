<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { AxesPicture, AxesVerdict, Pt } from "./procedure";
import { AXIS_COLOR, EYE_COLOR, EYE_NAME, stepFrame, type DynamicsSession } from "./step-frame";
import type { LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: AxesPicture | null; eyes: readonly LiveEye[] }>();

const verdicts: Record<AxesVerdict, string> = {
  ok: "", missing: "Step not seen", direction: "Unexpected direction", skew: "Axes not orthogonal", outside: "Drive leaves the frame",
};
const norm = (p: Pt | null) => p ? Math.hypot(p.x, p.y) : null;
const arrow = (from: Pt, to: Pt) => {
  const dx = to.x - from.x, dy = to.y - from.y, n = Math.hypot(dx, dy) || 1, ux = dx / n, uy = dy / n, h = Math.min(8, n / 3);
  return `M${from.x} ${from.y}L${to.x} ${to.y}M${to.x - h * ux + h * 0.5 * uy} ${to.y - h * uy - h * 0.5 * ux}L${to.x} ${to.y}` +
    `L${to.x - h * ux - h * 0.5 * uy} ${to.y - h * uy + h * 0.5 * ux}`;
};
const panels = computed(() => props.eyes.map(eye => {
  const view = props.picture?.eyes[eye] ?? null;
  const reach = view?.rest && view.x ? 1.6 * Math.hypot(view.x.x - view.rest.x, view.x.y - view.rest.y) : 0;
  const expected = view?.rest && view.expected ? (["x", "y"] as const).map(axis => ({ axis,
    d: `M${view.rest!.x} ${view.rest!.y}l${view.expected![axis].x * reach} ${view.expected![axis].y * reach}` })) : [];
  return { eye, view, expected, mat: stepFrame(props.session, "axes" + eye) };
}));
</script>

<template>
  <section class="axes" :class="`n${eyes.length}`" aria-label="Axes and range">
    <figure v-for="p in panels" :key="p.eye" :class="p.view ? (p.view.verdict === 'ok' ? 'ok' : 'fault') : 'idle'">
      <figcaption>
        <strong :style="{ color: EYE_COLOR[p.eye] }">{{ EYE_NAME[p.eye] }}</strong>
        <span class="readouts">
          <span class="direction" :title="p.view?.expected === null ? 'Direction unchecked · no steering calibration' : 'Direction checked against the steering calibration'">
            <StateGlyph :state="!p.view ? 'idle' : p.view.expected === null ? 'idle' : p.view.verdict === 'direction' ? 'fault' : 'ok'" :size="12" />dir</span>
          <span class="px" :style="{ color: AXIS_COLOR[p.eye].x }" title="Image px per drive volt, X">X {{ norm(p.view?.pxPerV.x ?? null)?.toFixed(1) ?? '—' }} px/V</span>
          <span class="px" :style="{ color: AXIS_COLOR[p.eye].y }" title="Image px per drive volt, Y">Y {{ norm(p.view?.pxPerV.y ?? null)?.toFixed(1) ?? '—' }} px/V</span>
          <span class="angle" title="Angle between the axes">∠ {{ p.view?.angleDeg?.toFixed(1) ?? '—' }}°</span>
          <span class="fits" :class="{ hidden: p.view?.fitsAmplitudeV == null }" title="Largest drive amplitude that keeps the box in frame">
            ≤ {{ p.view?.fitsAmplitudeV?.toFixed(2) ?? '—' }} V</span>
        </span>
        <StateGlyph :state="p.view ? (p.view.verdict === 'ok' ? 'ok' : 'fault') : 'idle'"
          :title="p.view ? (p.view.verdict === 'ok' ? 'Axes pass' : verdicts[p.view.verdict]) : undefined" />
      </figcaption>
      <FrameView class="frame" :mat="p.mat" :fullscreen="false" :overlay="false" :theme="EYE_COLOR[p.eye]">
        <g v-if="p.view" class="overlay" :transform="`scale(${p.view.scale})`">
          <polygon v-if="p.view.box" class="box" :points="p.view.box.map(c => c.x + ',' + c.y).join(' ')" />
          <path v-for="e in p.expected" :key="e.axis" class="expected" :d="e.d" :style="{ stroke: AXIS_COLOR[p.eye][e.axis] }" />
          <template v-if="p.view.rest">
            <path v-if="p.view.x" class="arrow" :d="arrow(p.view.rest, p.view.x)" :style="{ stroke: AXIS_COLOR[p.eye].x }" />
            <path v-if="p.view.y" class="arrow" :d="arrow(p.view.rest, p.view.y)" :style="{ stroke: AXIS_COLOR[p.eye].y }" />
            <text v-if="p.view.x" :x="p.view.x.x + 6" :y="p.view.x.y - 6" :style="{ fill: AXIS_COLOR[p.eye].x }">X</text>
            <text v-if="p.view.y" :x="p.view.y.x + 6" :y="p.view.y.y + 12" :style="{ fill: AXIS_COLOR[p.eye].y }">Y</text>
            <circle class="rest" :cx="p.view.rest.x" :cy="p.view.rest.y" r="4" />
          </template>
        </g>
        <template #empty><span class="empty" /></template>
      </FrameView>
      <p class="reason">{{ p.view && p.view.verdict !== 'ok' ? verdicts[p.view.verdict] : '' }}</p>
    </figure>
  </section>
</template>

<style scoped>
.axes { display: grid; gap: 12px; height: 100%; min-height: 0; }
.n1 { grid-template-columns: minmax(0, 1fr); }
.n2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
figure { margin: 0; min-width: 0; min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; gap: 6px; }
figcaption { display: flex; align-items: center; gap: 8px; }
.readouts { margin-left: auto; display: flex; gap: 12px; font-variant-numeric: tabular-nums; }
.readouts > span { text-align: right; }
.direction { display: inline-flex; align-items: center; gap: 4px; color: var(--text-muted); }
.px { min-width: 13ch; }
.angle { min-width: 8ch; }
.fits { min-width: 9ch; color: var(--warn); }
.hidden { visibility: hidden; }
.frame { height: 100% !important; min-height: 0; margin: 0 !important; background: var(--bg-canvas); }
.empty { position: absolute; inset: 0; }
.overlay { pointer-events: none; fill: none; }
.overlay * { vector-effect: non-scaling-stroke; }
.box { stroke: var(--ok); stroke-width: 1.5px; stroke-dasharray: 6 4; }
.fault .box { stroke: var(--danger); }
.expected { stroke-width: 1px; stroke-dasharray: 2 3; opacity: .6; }
.arrow { stroke-width: 2px; }
.rest { stroke: var(--text-bright); stroke-width: 1.5px; }
text { font: 12px var(--font-mono); stroke: none; }
.reason { margin: 0; min-height: 1.3em; color: var(--danger-text); }
</style>
