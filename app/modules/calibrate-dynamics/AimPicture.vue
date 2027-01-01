<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { ROLE } from "@lib/camera-config";
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { Status } from "@src/ui/status";
import { AIM_STABLE_FRAMES, type AimPicture, type AimRoom, type AimView, type FrameEdge, type Pt, type View } from "./procedure";
import { AIM_REJECTION, AIM_SEARCH, AIM_SITUATION, needText, needVolts } from "./step-causes";
import { EYE_COLOR, signed, stepFrame, type DynamicsSession } from "./step-frame";
import type { LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: AimPicture | null; eyes: readonly LiveEye[]; auto: boolean;
  /** A controller cut stopped Aim: the last picture stays, muted. */
  frozen?: boolean }>();

const rejections = AIM_REJECTION;
function stateOf(view: AimView | null): Status {
  if (!view) return "idle";
  if (view.rejection) return "fault";
  if (view.tolerancePx === null || view.stable >= AIM_STABLE_FRAMES) return "ok";
  return "pending";
}
function titleOf(view: AimView | null, offset: { x: number; y: number } | null) {
  if (!view) return "Waiting for a frame";
  if (view.rejection) return rejections[view.rejection];
  if (view.tolerancePx === null) return "One flashing LED isolated in the wide view; alignment is judged in the foveas";
  const r = offset ? Math.hypot(offset.x, offset.y).toFixed(0) : "—";
  const ring = `r ${r}/${view.tolerancePx.toFixed(0)} px`;
  return view.stable >= AIM_STABLE_FRAMES ? "Centred · " + ring : `Centring · ${view.stable}/${AIM_STABLE_FRAMES} frames · ${ring}`;
}
const cross = (c: { x: number; y: number }, h: number) => `M${c.x - h} ${c.y - h}l${2 * h} ${2 * h}m0 ${-2 * h}l${-2 * h} ${2 * h}`;
function edgeLine(edge: FrameEdge, w: number, h: number) {
  return { left: [0, 0, 0, h], right: [w, 0, w, h], top: [0, 0, w, 0], bottom: [0, h, w, h] }[edge];
}
/** An arrowhead at the ring's edge pointing from the spot to the centre:
 *  the way the spot has to move. */
function towardCentre(view: AimView, center: { x: number; y: number }) {
  if (!view.spot || view.tolerancePx === null || view.inside) return null;
  const dx = center.x - view.spot.x, dy = center.y - view.spot.y, n = Math.hypot(dx, dy);
  if (n <= view.tolerancePx) return null;
  const ux = dx / n, uy = dy / n, h = Math.max(12, view.tolerancePx * 0.18);
  const tip = { x: center.x - ux * view.tolerancePx, y: center.y - uy * view.tolerancePx };
  return `M${tip.x - h * ux + h * 0.55 * uy} ${tip.y - h * uy - h * 0.55 * ux}L${tip.x} ${tip.y}` +
    `L${tip.x - h * ux - h * 0.55 * uy} ${tip.y - h * uy + h * 0.55 * ux}`;
}
const searches = AIM_SEARCH;
const situations = AIM_SITUATION;
const situation = computed(() => props.picture?.situation ? situations[props.picture.situation] : null);
/** Each measured eye's need for the pose its aim uses; ▲ on an eye left unaimed past the limit. */
const needs = computed(() => (Object.entries(props.picture?.needs ?? {}) as [LiveEye, { lo: number; hi: number }][])
  .map(([eye, { lo, hi }]) => {
    // Past the limit only the least need matters on screen; the span is in the title.
    const limit = props.picture?.limitV ?? Infinity;
    return { eye, text: needText({ lo, hi }, limit), span: lo === hi ? needVolts(lo) : `${needVolts(lo)}–${needVolts(hi)}`, known: lo === hi,
      over: !!props.picture?.unaimed?.includes(eye) && props.picture.limitV != null && hi > props.picture.limitV };
  }));
const needsLine = computed(() => needs.value.filter(n => n.over).map(n => `${n.eye} needs ${n.text} V`).join(" · ") +
  (needs.value.some(n => n.over) ? ` · limit ±${props.picture?.limitV} V` : ""));
const needTitle = (n: { eye: LiveEye; known: boolean; over: boolean; span: string }) => `${ROLE[n.eye]}: ${n.span} V for the pose its aim uses` +
  (n.known ? "" : " · span over the searched distances: the LED's distance is unknown until an eye aims") +
  (n.over ? ` · past the ±${props.picture?.limitV} V aim limit` : "");
const searchFault = computed(() => situation.value ?? (props.picture?.search === "not-found" || props.picture?.search === "outside-limit"
  ? (props.picture.search === "outside-limit" && needsLine.value ? needsLine.value : searches[props.picture.search]) : null));
/** Aim failed on the wide view's verdict. */
const wideFailed = computed(() => props.picture?.search === "not-found" || props.picture?.search === "outside-limit" ||
  !!props.picture?.views.C?.rejection);
/** A fovea with nothing to judge: the search never aimed it. An eye the search did aim keeps its own verdict. */
function unaimed(id: View) {
  if (id === "C" || !wideFailed.value) return false;
  const searched = props.picture?.search === "not-found" || props.picture?.search === "outside-limit";
  return !searched || !!props.picture?.unaimed?.includes(id);
}
function poseTitle(room: AimRoom | null | undefined, gain: number | null) {
  const limit = `aim limit ±${props.picture?.limitV ?? "—"} V`;
  const gainText = gain === null ? "" : ` · gain ${gain.toFixed(0)} dB`;
  if (!room) return "Commanded mirror pose · " + limit + gainText;
  const left = `${room.x.toFixed(1)} V left on x, ${room.y.toFixed(1)} V on y`;
  return `Commanded mirror pose · ${limit} · ${left}` + (room.short ? ` · the ±${room.needV} V drive will not fit` : "") + gainText;
}
/** Whether a point lies inside a polygon (even-odd). */
function inside(p: { x: number; y: number }, poly: readonly { x: number; y: number }[]) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) hit = !hit;
  }
  return hit;
}
/** The tile's own text: a situation only where its evidence is drawn. */
function reasonOf(id: View, view: AimView | null, room: AimRoom | null | undefined) {
  const evidence = props.picture?.situation === "several-leds" ? (view?.candidates.length ?? 0) > 1 : true;
  if (situation.value && evidence) return situation.value;
  // An eye beyond the limit says so under its own fovea: the wide tile does not repeat it.
  if (id === "C" && searchFault.value && !situation.value && !needs.value.some(n => n.over)) return searchFault.value;
  const need = id !== "C" ? needs.value.find(n => n.eye === id) : undefined;
  if (id !== "C" && props.picture?.unaimed?.includes(id))
    return need?.over ? `Beyond the aim limit · needs ${need.text} V` : "LED not found inside the aim limit";
  if (view?.rejection && !(view.rejection === "multiple" && (view.candidates.length ?? 0) < 2)) return rejections[view.rejection];
  return room?.short ? "Near the aim limit" : "";
}
/** Smallest drawn outline, screen px: a region the limit shrinks to a speck stays visible. */
const MIN_OUTLINE_PX = 14;
/** Outline label height as a share of the published picture's width. */
const LABEL_SHARE = 0.04;
/** An eye's reach outline with its label; a region smaller than the minimum is drawn as a ring around it. */
function outline(eye: LiveEye, hull: Pt[], scale: number, width: number, height: number) {
  const xs = hull.map(p => p.x), ys = hull.map(p => p.y);
  const box = { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
  const c = { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
  const min = MIN_OUTLINE_PX / scale, small = hull.length < 3 || Math.max(box.x1 - box.x0, box.y1 - box.y0) < min;
  const r = Math.max(min, Math.hypot(box.x1 - box.x0, box.y1 - box.y0) / 2);
  const path = small ? `M${c.x - r} ${c.y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`
    : "M" + hull.map(p => `${p.x} ${p.y}`).join("L") + "Z";
  // L labels its outline's top-left, R its bottom-right: coinciding regions keep both legible.
  // Labels keep a fixed share of the picture's width: the tile shows it scaled down.
  const pad = 4 / scale, size = Math.max(12, LABEL_SHARE * width * scale) / scale;
  // Clamped inside the frame, a label at its edge reads in full.
  const labelWidth = 7 * size;
  const at = eye === "L" ? { x: small ? c.x - r : box.x0, y: (small ? c.y - r : box.y0) - pad }
    : { x: small ? c.x + r : box.x1, y: (small ? c.y + r : box.y1) + pad + size };
  const x = eye === "L" ? Math.min(Math.max(at.x, pad), width - labelWidth - pad) : Math.max(Math.min(at.x, width - pad), labelWidth + pad);
  const y = Math.min(Math.max(at.y, size + pad), height - pad);
  const label = { x, y, size, anchor: eye === "L" ? "start" : "end" };
  return { eye, path, small, label };
}
const poseOf = (id: View) => id === "C" ? null : props.picture?.pose?.[id === "L" ? "left" : "right"] ?? null;
/** Left, Center, Right, as in every window; the wide view is there only for the search. */
const views = computed(() => (["L", "C", "R"] as const).filter(id => id === "C" ? props.auto : props.eyes.includes(id)).map((id: View) => {
  const view = props.picture?.views[id] ?? null;
  const center = view && { x: view.width / 2, y: view.height / 2 };
  const offset = view?.spot && center ? { x: view.spot.x - center.x, y: view.spot.y - center.y } : null;
  const room = id === "C" ? null : props.picture?.room?.[id] ?? null;
  const reason = reasonOf(id, view, room);
  const evidence = !!reason && reason !== "Near the aim limit";
  const reaches = id === "C" ? Object.entries(props.picture?.wideReach ?? {}) as [LiveEye, Pt[]][] : [];
  const state: Status = evidence ? "fault" : unaimed(id) ? "idle" : situation.value ? "idle" : stateOf(view);
  return { id, view, center, offset, state, reason,
    reach: view ? reaches.map(([eye, hull]) => outline(eye, hull, view.scale, view.width, view.height)) : [],
    spotOut: !!(view?.spot && reaches.some(([, hull]) => !inside(view.spot!, hull))),
    title: (evidence ? reason : "") || [titleOf(view, offset), id === "C" ? props.picture?.wideDetail : null].filter(Boolean).join(" · "),
    toward: view && center && (id === "C" ? !wideFailed.value : !unaimed(id)) ? towardCentre(view, center) : null, pose: poseOf(id), room, gain: id === "C" ? null : props.picture?.gainDb[id] ?? null,
    edge: view?.edge ? edgeLine(view.edge, view.width, view.height) : null,
    mat: stepFrame(props.session, "aim" + id) };
}));
const ratio = computed(() => { const [h, w] = views.value.find(v => v.mat)?.mat?.shape ?? [3, 4]; return w! / h!; });
</script>

<template>
  <section class="aim" :style="{ '--ratio': ratio }" :class="[`n${views.length}`, { frozen }]" aria-label="Aim" :title="frozen ? 'The last picture before the controller cut the mirrors' : undefined">
    <figure v-for="v in views" :key="v.id" :class="v.state">
      <figcaption>
        <span class="text-caption">{{ ROLE[v.id] }}</span>
        <StateGlyph :state="v.state" :title="v.title" />
        <span class="readouts">
          <span v-if="v.id !== 'C'" :class="['pose', { short: v.room?.short }]" :title="poseTitle(v.room, v.gain)">
            {{ v.pose ? signed(v.pose.x, 2) + ', ' + signed(v.pose.y, 2) : '—' }} V</span>
          <span v-if="v.id === 'C' && needs.length" class="needs">
            <span v-for="n in needs" :key="n.eye" :class="{ over: n.over }" :style="n.over ? undefined : { color: EYE_COLOR[n.eye] }"
              :title="needTitle(n)">{{ n.eye }} {{ n.text }}{{ n.over ? "▲" : "" }}</span>V
          </span>
          <span v-if="v.id === 'C'" class="readout" title="LED position in the wide view, px: x, y">
            {{ v.view?.spot ? v.view.spot.x.toFixed(0) + ',' + v.view.spot.y.toFixed(0) : '—' }}
          </span>
          <span v-else class="readout" title="LED offset from centre, px">
            Δ {{ v.offset ? signed(v.offset.x, 1) : '—' }}, {{ v.offset ? signed(v.offset.y, 1) : '—' }}
          </span>
        </span>
      </figcaption>
      <FrameView class="frame" :mat="v.mat" :fullscreen="false" :info="false" :theme="EYE_COLOR[v.id]">
        <g v-if="v.view && v.center" class="overlay" :transform="`scale(${v.view.scale})`">
          <g v-for="r in v.reach" :key="r.eye" :class="['reach', r.eye, { small: r.small }]" :style="{ stroke: EYE_COLOR[r.eye], fill: EYE_COLOR[r.eye] }">
            <title>What the {{ ROLE[r.eye] }} mirror reaches under the ±{{ picture?.limitV }} V aim limit{{ r.small ? ' · a region smaller than the ring' : '' }}</title>
            <path :d="r.path" />
            <text :x="r.label.x" :y="r.label.y" :font-size="r.label.size" :text-anchor="r.label.anchor">{{ r.eye }} ±{{ picture?.limitV }} V</text>
          </g>
          <circle v-if="v.view.tolerancePx !== null" class="ring" :cx="v.center.x" :cy="v.center.y" :r="v.view.tolerancePx" />
          <path class="centre" :d="`M${v.center.x - 6} ${v.center.y}h12M${v.center.x} ${v.center.y - 6}v12`" />
          <line v-if="v.edge" class="edge" :x1="v.edge[0]" :y1="v.edge[1]" :x2="v.edge[2]" :y2="v.edge[3]" />
          <path v-for="(c, i) in v.view.candidates" :key="i" class="candidate" :d="cross(c, 8 / v.view.scale)" />
          <circle v-if="v.view.faint" class="brightest" :cx="v.view.faint.x" :cy="v.view.faint.y" r="6" />
          <template v-if="v.view.spot">
            <line class="offset" :x1="v.center.x" :y1="v.center.y" :x2="v.view.spot.x" :y2="v.view.spot.y" />
            <path v-if="v.toward" class="toward" :d="v.toward" />
            <circle :class="['spot', { saturated: v.view.rejection === 'saturated', out: v.spotOut }]" :cx="v.view.spot.x" :cy="v.view.spot.y"
              :r="v.view.tolerancePx === null ? 10 : 5" />
          </template>
        </g>
      </FrameView>
      <p :class="['reason', { warn: v.reason === 'Near the aim limit' }]" :title="v.reason || undefined">{{ v.reason }}</p>
    </figure>
  </section>
</template>

<style scoped>
.frozen > figure { opacity: .45; }
/* As wide as the page allows and no higher than it leaves: a picture's box is its picture. */
.aim { --caption: var(--h-caption); --beside: calc(var(--caption) + var(--sp-6)); --picture: calc((100cqh - var(--beside)) * var(--ratio));
  display: grid; justify-content: start; align-content: start; gap: var(--sp-8); }
/* A column is never narrower than the one line of its caption, however low the picture. */
.n1 { grid-template-columns: minmax(0, max(var(--picture), 44ch)); }
.n2 { grid-template-columns: repeat(2, minmax(0, max(var(--picture), 44ch))); }
.n3 { grid-template-columns: repeat(3, minmax(0, max(var(--picture), 44ch))); }
figure { margin: 0; min-width: 0; min-height: 0; display: grid; gap: var(--sp-6); }
figcaption { display: flex; align-items: center; gap: var(--sp-6); block-size: var(--caption); padding-inline-end: var(--sp-4); min-width: 0; white-space: nowrap; }
/* Right-aligned while it fits; past that it clips at its end, never its start. */
.readouts { display: flex; gap: var(--sp-8); margin-left: auto; min-width: 0; overflow: hidden; }
@media (max-width: 1000px) {
  .aim { --caption: calc(2 * var(--h-caption)); }
  figcaption { flex-wrap: wrap; gap: 0 var(--sp-6); align-content: start; }
  figcaption > * { block-size: var(--h-caption); line-height: var(--h-caption); }
  .readouts { flex: 0 0 100%; justify-content: space-between; }
}
.pose, .readout { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pose.short { color: var(--warn); }
.reason.warn { color: var(--warn); }
.pose { flex: 0 1 auto; text-align: right; color: var(--text-strong); font-variant-numeric: tabular-nums; }
.toward { stroke: var(--warn); stroke-width: 2.5px; fill: none; }
.readout { flex: none; text-align: right; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.frame { height: auto !important; max-inline-size: var(--picture); aspect-ratio: var(--ratio); margin: 0 !important; }
.reach path { fill: none; stroke-width: 1.5px; stroke-dasharray: 5 5; }
.reach.small path { stroke-dasharray: 3 3; }
/* R's dashes fall in L's gaps: coinciding outlines show both colours. */
.reach.R path { stroke-dashoffset: 5; }
.reach.R.small path { stroke-dashoffset: 3; }
.reach text { stroke: none; font-weight: var(--fw-strong); paint-order: stroke; }
.needs { display: flex; gap: var(--sp-6); flex: none; white-space: nowrap; font-variant-numeric: tabular-nums; }
.needs .over { color: var(--danger-text); }
.spot.out { stroke: var(--danger); }
.overlay { pointer-events: none; fill: none; }
.overlay * { vector-effect: non-scaling-stroke; }
.ring { stroke: var(--warn); stroke-width: 2px; }
.idle .ring { stroke: var(--text-muted); }
.ok .ring { stroke: var(--ok); }
.fault .ring { stroke: var(--danger); }
.centre { stroke: var(--text-muted); stroke-width: 1px; }
.offset { stroke: var(--text); stroke-width: 1px; stroke-dasharray: 4 3; }
.spot { stroke: var(--text); stroke-width: 2px; }
.spot.saturated { stroke: var(--danger); fill: color-mix(in srgb, var(--danger) 55%, transparent); }
.candidate { stroke: var(--danger); stroke-width: 2px; }
.brightest { stroke: var(--danger); stroke-width: 1.5px; stroke-dasharray: 3 3; }
.edge { stroke: var(--danger); stroke-width: 4px; }
/* Over the foot of its picture; a long one wraps. */
.frame, .reason { grid-area: 2 / 1; }
.reason { z-index: 1; align-self: end; margin: 0; padding: var(--sp-2) var(--sp-6); line-height: var(--h-table-row); background: color-mix(in srgb, var(--bg-canvas) 80%, transparent); color: var(--danger-text); }
.reason:empty { display: none; }
</style>
