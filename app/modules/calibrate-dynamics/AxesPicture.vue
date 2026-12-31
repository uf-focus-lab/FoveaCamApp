<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { ROLE } from "@lib/camera-config";
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { zoomed, type AxesPicture, type AxesView, type Pt } from "./procedure";
import { AXES_VERDICT } from "./step-causes";
import { AXIS_COLOR, EYE_COLOR, stepFrame, type DynamicsSession } from "./step-frame";
import type { LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: AxesPicture | null; eyes: readonly LiveEye[] }>();

const verdicts = AXES_VERDICT;
const norm = (p: Pt | null) => p ? Math.hypot(p.x, p.y) : null;
const arrow = (from: Pt, to: Pt) => {
  const dx = to.x - from.x, dy = to.y - from.y, n = Math.hypot(dx, dy) || 1, ux = dx / n, uy = dy / n, h = Math.min(14, n / 3);
  return `M${from.x} ${from.y}L${to.x} ${to.y}M${to.x - h * ux + h * 0.5 * uy} ${to.y - h * uy - h * 0.5 * ux}L${to.x} ${to.y}` +
    `L${to.x - h * ux - h * 0.5 * uy} ${to.y - h * uy + h * 0.5 * ux}`;
};
/** Where an arrow's label sits: beside its head, offset across the arrow on the side away from the other arrow's tip. */
function labelAt(from: Pt, to: Pt, other: Pt | null) {
  const dx = to.x - from.x, dy = to.y - from.y, n = Math.hypot(dx, dy) || 1, ux = dx / n, uy = dy / n;
  const head = Math.min(14, n / 3), gap = 12;
  let px = -uy, py = ux;
  if (other && (other.x - from.x) * px + (other.y - from.y) * py > 0) { px = -px; py = -py; }
  return { x: to.x - ux * head / 2 + px * gap, y: to.y - uy * head / 2 + py * gap };
}
/** Sensor points in the published picture: the zoomed window, or the whole frame. */
function placer(view: AxesView) {
  const zoom = view.zoom;
  return zoom ? (p: Pt) => zoomed(zoom, p) : (p: Pt) => ({ x: p.x * view.scale, y: p.y * view.scale });
}
const panels = computed(() => props.eyes.map(eye => {
  const view = props.picture?.eyes[eye] ?? null;
  if (!view) return { eye, view, drawn: null, mat: stepFrame(props.session, "axes" + eye) };
  const at = placer(view);
  const rest = view.rest && at(view.rest), x = view.x && at(view.x), y = view.y && at(view.y);
  const reach = view.rest && view.x ? 1.6 * Math.hypot(view.x.x - view.rest.x, view.x.y - view.rest.y) : 0;
  const expected = view.rest && view.expected ? (["x", "y"] as const).map(axis => {
    const end = at({ x: view.rest!.x + view.expected![axis].x * reach, y: view.rest!.y + view.expected![axis].y * reach });
    return { axis, d: `M${rest!.x} ${rest!.y}L${end.x} ${end.y}` };
  }) : [];
  const box = view.box?.map(at).map(c => c.x + "," + c.y).join(" ") ?? null;
  // The part of a zoomed window that lies past the sensor's edge.
  let outside: string | null = null;
  if (view.zoom) {
    const a = at({ x: 0, y: 0 }), b = at({ x: view.width, y: view.height }), { outWidth: w, outHeight: h } = view.zoom;
    if (a.x > 0 || a.y > 0 || b.x < w || b.y < h)
      outside = `M0 0H${w}V${h}H0ZM${a.x} ${a.y}V${b.y}H${b.x}V${a.y}Z`;
  }
  const labels = rest ? { x: x && labelAt(rest, x, y), y: y && labelAt(rest, y, x) } : { x: null, y: null };
  return { eye, view, drawn: { rest, x, y, expected, box, outside, labels }, mat: stepFrame(props.session, "axes" + eye) };
}));
const ratio = computed(() => { const [h, w] = panels.value.find(v => v.mat)?.mat?.shape ?? [3, 4]; return w! / h!; });
</script>

<template>
  <section class="axes" :style="{ '--ratio': ratio }" :class="`n${eyes.length}`" aria-label="Axes and range">
    <figure v-for="p in panels" :key="p.eye" :class="p.view ? (p.view.verdict === 'ok' ? 'ok' : 'fault') : 'idle'">
      <figcaption>
        <span class="text-caption">{{ ROLE[p.eye] }}</span>
        <StateGlyph :state="p.view ? (p.view.verdict === 'ok' ? 'ok' : 'fault') : 'idle'"
          :title="p.view ? (p.view.verdict === 'ok' ? 'Axes pass' : verdicts[p.view.verdict]) : undefined" />
        <span class="readouts">
          <span class="direction" :title="p.view?.expected === null ? 'Direction unchecked · no steering calibration' : 'Direction checked against the steering calibration'">
            <StateGlyph :state="!p.view ? 'idle' : p.view.expected === null ? 'idle' : p.view.verdict === 'direction' ? 'fault' : 'ok'" :size="12" />dir</span>
          <span class="px" :style="{ color: AXIS_COLOR[p.eye].x }" title="Image px per drive volt, X">X {{ norm(p.view?.pxPerV.x ?? null)?.toFixed(1) ?? '—' }} px/V</span>
          <span class="px" :style="{ color: AXIS_COLOR[p.eye].y }" title="Image px per drive volt, Y">Y {{ norm(p.view?.pxPerV.y ?? null)?.toFixed(1) ?? '—' }} px/V</span>
          <span class="angle" title="Angle between the axes">∠ {{ p.view?.angleDeg?.toFixed(1) ?? '—' }}°</span>
          <span class="fits" :class="{ hidden: p.view?.fitsAmplitudeV == null }" title="Largest drive amplitude that keeps the box in frame">
            ≤ {{ p.view?.fitsAmplitudeV?.toFixed(2) ?? '—' }} V</span>
        </span>
      </figcaption>
      <FrameView class="frame" :mat="p.mat" :fullscreen="false" :info="false" :theme="EYE_COLOR[p.eye]">
        <g v-if="p.drawn" class="overlay">
          <path v-if="p.drawn.outside" class="outside" fill-rule="evenodd" :d="p.drawn.outside">
            <title>Outside the frame</title>
          </path>
          <polygon v-if="p.drawn.box" class="box" :points="p.drawn.box" />
          <path v-for="e in p.drawn.expected" :key="e.axis" class="expected" :d="e.d" :style="{ stroke: AXIS_COLOR[p.eye][e.axis] }" />
          <template v-if="p.drawn.rest">
            <path v-if="p.drawn.x" class="arrow" :d="arrow(p.drawn.rest, p.drawn.x)" :style="{ stroke: AXIS_COLOR[p.eye].x }" />
            <path v-if="p.drawn.y" class="arrow" :d="arrow(p.drawn.rest, p.drawn.y)" :style="{ stroke: AXIS_COLOR[p.eye].y }" />
            <text v-if="p.drawn.labels.x" :x="p.drawn.labels.x.x" :y="p.drawn.labels.x.y" :style="{ fill: AXIS_COLOR[p.eye].x }">X</text>
            <text v-if="p.drawn.labels.y" :x="p.drawn.labels.y.x" :y="p.drawn.labels.y.y" :style="{ fill: AXIS_COLOR[p.eye].y }">Y</text>
            <circle class="rest" :cx="p.drawn.rest.x" :cy="p.drawn.rest.y" r="5" />
          </template>
        </g>
        <template #empty><span class="empty" /></template>
      </FrameView>
      <p class="reason">{{ p.view && p.view.verdict !== 'ok' ? verdicts[p.view.verdict] : '' }}</p>
    </figure>
  </section>
</template>

<style scoped>
/* As wide as the page allows and no higher than it leaves: a picture's box is its picture. */
.axes { --beside: calc(var(--h-caption) + 2 * var(--sp-6) + var(--h-table-row)); --picture: calc((100cqh - var(--beside)) * var(--ratio));
  display: grid; justify-content: start; align-content: start; gap: var(--sp-8); }
/* A column is never narrower than the one line of its caption, however low the picture. */
.n1 { grid-template-columns: minmax(0, max(var(--picture), 66ch)); }
.n2 { grid-template-columns: repeat(2, minmax(0, max(var(--picture), 66ch))); }
figure { margin: 0; min-width: 0; min-height: 0; display: grid; gap: var(--sp-6); }
figcaption { display: flex; align-items: center; gap: var(--sp-6); block-size: var(--h-caption); min-width: 0; white-space: nowrap; }
.readouts { margin-left: auto; display: flex; gap: var(--sp-12); min-width: 0; overflow: hidden; font-variant-numeric: tabular-nums; }
.readouts > span { text-align: right; white-space: nowrap; }
.direction { display: inline-flex; align-items: center; gap: var(--sp-4); color: var(--text-muted); }
.px { min-width: 13ch; }
.angle { min-width: 8ch; }
.fits { min-width: 9ch; color: var(--warn); }
.hidden { visibility: hidden; }
.frame { height: auto !important; max-inline-size: var(--picture); aspect-ratio: var(--ratio); margin: 0 !important; background: var(--bg-canvas); }
.empty { position: absolute; inset: 0; }
.overlay { pointer-events: none; fill: none; }
.overlay * { vector-effect: non-scaling-stroke; }
.box { stroke: var(--text); stroke-width: 1.5px; stroke-dasharray: 8 5; opacity: .8; }
.outside { fill: var(--danger); fill-opacity: .18; stroke: var(--danger); stroke-width: 1.5px; }
.fault .box { stroke: var(--danger); }
.expected { stroke-width: 1px; stroke-dasharray: 2 3; opacity: .6; }
.arrow { stroke-width: 3px; }
.expected { stroke-width: 1.5px; }
.rest { stroke: var(--text); stroke-width: 1.5px; }
text { font: var(--fs-title) var(--font-mono); stroke: none; text-anchor: middle; dominant-baseline: central; }
.reason { margin: 0; min-height: var(--h-table-row); color: var(--danger-text); }
</style>
