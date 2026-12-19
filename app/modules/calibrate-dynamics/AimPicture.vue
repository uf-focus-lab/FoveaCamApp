<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { Status } from "@src/ui/status";
import { AIM_STABLE_FRAMES, type AimPicture, type AimSituation, type AimRejection, type AimRoom, type AimView, type FrameEdge, type View } from "./procedure";
import { EYE_COLOR, EYE_NAME, signed, stepFrame, type DynamicsSession } from "./step-frame";
import type { LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: AimPicture | null; eyes: readonly LiveEye[]; auto: boolean }>();

const rejections: Record<AimRejection, string> = {
  none: "No LED", dim: "Dim", saturated: "Saturated", multiple: "Several spots", edge: "At edge", busy: "Scene flickers",
};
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
const searches: Record<"not-found" | "outside-limit", string> = {
  "not-found": "LED not found inside the aim limit", "outside-limit": "LED beyond the aim limit",
};
const situations: Record<AimSituation, string> = { "several-leds": "Several LEDs", "not-flashing": "LED not flashing" };
const situation = computed(() => props.picture?.situation ? situations[props.picture.situation] : null);
const searchFault = computed(() => situation.value ?? (props.picture?.search === "not-found" || props.picture?.search === "outside-limit"
  ? searches[props.picture.search] : null));
function poseTitle(room: AimRoom | null | undefined) {
  const limit = `aim limit ±${props.picture?.limitV ?? "—"} V`;
  if (!room) return "Commanded mirror pose · " + limit;
  const left = `${room.x.toFixed(1)} V left on x, ${room.y.toFixed(1)} V on y`;
  return `Commanded mirror pose · ${limit} · ${left}` + (room.short ? ` · the ±${room.needV} V drive will not fit` : "");
}
const poseOf = (id: View) => id === "C" ? null : props.picture?.pose?.[id === "L" ? "left" : "right"] ?? null;
const views = computed(() => [...(props.auto ? ["C" as const] : []), ...props.eyes].map((id: View) => {
  const view = props.picture?.views[id] ?? null;
  const center = view && { x: view.width / 2, y: view.height / 2 };
  const offset = view?.spot && center ? { x: view.spot.x - center.x, y: view.spot.y - center.y } : null;
  const state = stateOf(view);
  const searching = situation.value ?? (id === "C" && searchFault.value);
  return { id, view, center, offset, state: searching ? "fault" as const : state, title: searching || [titleOf(view, offset), id === "C" ? props.picture?.wideDetail : null].filter(Boolean).join(" · "),
    toward: view && center ? towardCentre(view, center) : null, pose: poseOf(id), room: id === "C" ? null : props.picture?.room?.[id] ?? null, gain: id === "C" ? null : props.picture?.gainDb[id] ?? null,
    edge: view?.edge ? edgeLine(view.edge, view.width, view.height) : null,
    mat: stepFrame(props.session, "aim" + id) };
}));
</script>

<template>
  <section class="aim" :class="`n${views.length}`" aria-label="Aim">
    <figure v-for="v in views" :key="v.id" :class="v.state">
      <figcaption>
        <strong :style="{ color: EYE_COLOR[v.id] }">{{ EYE_NAME[v.id] }}</strong>
        <span v-if="v.id !== 'C'" :class="['pose', { short: v.room?.short }]" :title="poseTitle(v.room)">
          {{ v.pose ? signed(v.pose.x, 2) + ', ' + signed(v.pose.y, 2) : '—' }} V</span>
        <span v-if="v.id !== 'C'" class="gain" title="Fovea gain">{{ v.gain?.toFixed(0) ?? '—' }} dB</span>
        <span v-if="v.id === 'C'" class="readout" title="LED position in the wide view, px">
          x {{ v.view?.spot ? v.view.spot.x.toFixed(0) : '—' }} · y {{ v.view?.spot ? v.view.spot.y.toFixed(0) : '—' }}
        </span>
        <span v-else class="readout" title="LED offset from centre, px">
          Δx {{ v.offset ? signed(v.offset.x, 1) : '—' }} · Δy {{ v.offset ? signed(v.offset.y, 1) : '—' }}
        </span>
        <StateGlyph :state="v.state" :title="v.title" />
      </figcaption>
      <FrameView class="frame" :mat="v.mat" :fullscreen="false" :overlay="false" :theme="EYE_COLOR[v.id]">
        <g v-if="v.view && v.center" class="overlay" :transform="`scale(${v.view.scale})`">
          <circle v-if="v.view.tolerancePx !== null" class="ring" :cx="v.center.x" :cy="v.center.y" :r="v.view.tolerancePx" />
          <path class="centre" :d="`M${v.center.x - 6} ${v.center.y}h12M${v.center.x} ${v.center.y - 6}v12`" />
          <line v-if="v.edge" class="edge" :x1="v.edge[0]" :y1="v.edge[1]" :x2="v.edge[2]" :y2="v.edge[3]" />
          <path v-for="(c, i) in v.view.candidates" :key="i" class="candidate" :d="cross(c, 8 / v.view.scale)" />
          <circle v-if="v.view.faint" class="brightest" :cx="v.view.faint.x" :cy="v.view.faint.y" r="6" />
          <template v-if="v.view.spot">
            <line class="offset" :x1="v.center.x" :y1="v.center.y" :x2="v.view.spot.x" :y2="v.view.spot.y" />
            <path v-if="v.toward" class="toward" :d="v.toward" />
            <circle :class="['spot', { saturated: v.view.rejection === 'saturated' }]" :cx="v.view.spot.x" :cy="v.view.spot.y"
              :r="v.view.tolerancePx === null ? 10 : 5" />
          </template>
        </g>
        <template #empty><span class="empty" /></template>
      </FrameView>
      <p :class="['reason', { warn: !situation && !v.view?.rejection && v.room?.short }]">{{ situation
        ?? (v.id === 'C' && searchFault ? searchFault
        : v.view?.rejection ? rejections[v.view.rejection] : v.room?.short ? 'Near the aim limit' : '') }}</p>
    </figure>
  </section>
</template>

<style scoped>
.aim { display: grid; gap: 12px; height: 100%; min-height: 0; }
.n1 { grid-template-columns: minmax(0, 1fr); }
.n2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.n3 { grid-template-columns: minmax(0, .7fr) repeat(2, minmax(0, 1fr)); }
figure { margin: 0; min-width: 0; min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; gap: 6px; }
figcaption { display: flex; align-items: center; gap: 8px; }
figcaption strong { margin-right: auto; }
.pose, .gain, .readout { white-space: nowrap; }
.pose.short { color: var(--warn); }
.reason.warn { color: var(--warn); }
.pose { min-width: 17ch; text-align: right; color: var(--text-strong); font-variant-numeric: tabular-nums; }
.gain { min-width: 6ch; text-align: right; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.toward { stroke: var(--warn); stroke-width: 2.5px; fill: none; }
.readout { min-width: 22ch; text-align: right; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.frame { height: 100% !important; min-height: 0; margin: 0 !important; background: var(--bg-canvas); }
.empty { position: absolute; inset: 0; }
.overlay { pointer-events: none; fill: none; }
.overlay * { vector-effect: non-scaling-stroke; }
.ring { stroke: var(--warn); stroke-width: 2px; }
.ok .ring { stroke: var(--ok); }
.fault .ring { stroke: var(--danger); }
.centre { stroke: var(--text-muted); stroke-width: 1px; }
.offset { stroke: var(--text-bright); stroke-width: 1px; stroke-dasharray: 4 3; }
.spot { stroke: var(--text-bright); stroke-width: 2px; }
.spot.saturated { stroke: var(--danger); fill: color-mix(in srgb, var(--danger) 55%, transparent); }
.candidate { stroke: var(--danger); stroke-width: 2px; }
.brightest { stroke: var(--danger); stroke-width: 1.5px; stroke-dasharray: 3 3; }
.edge { stroke: var(--danger); stroke-width: 4px; }
.reason { margin: 0; min-height: 1.3em; color: var(--danger-text); }
</style>
