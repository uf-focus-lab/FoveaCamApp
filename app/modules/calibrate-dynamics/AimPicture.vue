<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { Status } from "@src/ui/status";
import { AIM_STABLE_FRAMES, type AimPicture, type AimRejection, type AimView, type FrameEdge, type View } from "./procedure";
import { EYE_COLOR, EYE_NAME, signed, stepFrame, type DynamicsSession } from "./step-frame";
import type { LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: AimPicture | null; eyes: readonly LiveEye[]; auto: boolean }>();

const rejections: Record<AimRejection, string> = {
  none: "No LED", dim: "Dim", saturated: "Saturated", multiple: "Several spots", edge: "At edge",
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
  if (view.tolerancePx === null) return "LED found";
  const r = offset ? Math.hypot(offset.x, offset.y).toFixed(0) : "—";
  const ring = `r ${r}/${view.tolerancePx.toFixed(0)} px`;
  return view.stable >= AIM_STABLE_FRAMES ? "Centred · " + ring : `Centring · ${view.stable}/${AIM_STABLE_FRAMES} frames · ${ring}`;
}
function edgeLine(edge: FrameEdge, w: number, h: number) {
  return { left: [0, 0, 0, h], right: [w, 0, w, h], top: [0, 0, w, 0], bottom: [0, h, w, h] }[edge];
}
const views = computed(() => [...(props.auto ? ["C" as const] : []), ...props.eyes].map((id: View) => {
  const view = props.picture?.views[id] ?? null;
  const center = view && { x: view.width / 2, y: view.height / 2 };
  const offset = view?.spot && center ? { x: view.spot.x - center.x, y: view.spot.y - center.y } : null;
  const state = stateOf(view);
  return { id, view, center, offset, state, title: titleOf(view, offset), edge: view?.edge ? edgeLine(view.edge, view.width, view.height) : null,
    mat: stepFrame(props.session, "aim" + id) };
}));
</script>

<template>
  <section class="aim" :class="`n${views.length}`" aria-label="Aim">
    <figure v-for="v in views" :key="v.id" :class="v.state">
      <figcaption>
        <strong :style="{ color: EYE_COLOR[v.id] }">{{ EYE_NAME[v.id] }}</strong>
        <span class="readout" :title="v.id === 'C' ? 'LED in the wide view, px' : 'LED offset from centre, px'">
          Δx {{ v.offset ? signed(v.offset.x, 1) : '—' }} · Δy {{ v.offset ? signed(v.offset.y, 1) : '—' }}
        </span>
        <StateGlyph :state="v.state" :title="v.title" />
      </figcaption>
      <FrameView class="frame" :mat="v.mat" :fullscreen="false" :overlay="false" :theme="EYE_COLOR[v.id]">
        <g v-if="v.view && v.center" class="overlay" :transform="`scale(${v.view.scale})`">
          <circle v-if="v.view.tolerancePx !== null" class="ring" :cx="v.center.x" :cy="v.center.y" :r="v.view.tolerancePx" />
          <path class="centre" :d="`M${v.center.x - 6} ${v.center.y}h12M${v.center.x} ${v.center.y - 6}v12`" />
          <line v-if="v.edge" class="edge" :x1="v.edge[0]" :y1="v.edge[1]" :x2="v.edge[2]" :y2="v.edge[3]" />
          <path v-for="(c, i) in v.view.candidates" :key="i" class="candidate" :d="`M${c.x - 6} ${c.y - 6}l12 12m0 -12l-12 12`" />
          <circle v-if="v.view.brightest" class="brightest" :cx="v.view.brightest.x" :cy="v.view.brightest.y" r="6" />
          <template v-if="v.view.spot">
            <line class="offset" :x1="v.center.x" :y1="v.center.y" :x2="v.view.spot.x" :y2="v.view.spot.y" />
            <circle :class="['spot', { saturated: v.view.rejection === 'saturated' }]" :cx="v.view.spot.x" :cy="v.view.spot.y"
              :r="v.view.tolerancePx === null ? 10 : 5" />
          </template>
        </g>
        <template #empty><span class="empty" /></template>
      </FrameView>
      <p class="reason">{{ v.view?.rejection ? rejections[v.view.rejection] : '' }}</p>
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
.readout { margin-left: auto; min-width: 22ch; text-align: right; color: var(--text-muted); font-variant-numeric: tabular-nums; }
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
