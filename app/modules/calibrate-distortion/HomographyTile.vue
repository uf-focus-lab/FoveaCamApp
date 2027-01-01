<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- What each eye's homography does to its picture: the frame as the camera gives it, dashed, and where it goes; below, the shift, size and turn in it, then the matrices. -->
<script setup lang="ts">
import { computed } from "vue";
import { ROLE, THEME } from "@lib/camera-config";
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import type { ProjectionView } from "./contract";
import { placement, warpedFrame, type Size } from "./homography";

const props = defineProps<{ projection: Record<"L" | "R", ProjectionView>; size: Size }>();
const EYES = ["L", "R"] as const;
/** The frame, with a quarter of it around. */
const box = computed(() => [-.25, -.25, 1.5, 1.5].map((part, i) => part * (i % 2 ? props.size.height : props.size.width)).join(" "));
const outlines = computed(() => EYES.map((role) => {
  const corners = props.projection[role] && warpedFrame(props.projection[role]!.H, props.size);
  return { role, points: corners?.map(({ x, y }) => `${x},${y}`).join(" ") };
}));
const signed = (value: number, digits = 2) => `${value < 0 ? "−" : "+"}${Math.abs(value).toFixed(digits)}`;
const placements = computed(() => EYES.map((role) => {
  const at = props.projection[role] && placement(props.projection[role]!.H);
  return { role, none: !at, x: at ? signed(at.x, 1) : "—", y: at ? signed(at.y, 1) : "—", scale: at ? at.scale.toFixed(3) : "—", turn: at ? signed(at.turn) : "—" };
}));
</script>

<template>
  <figure>
    <figcaption class="text-caption" title="Where each fovea picture goes in the wide frame · shown only: Drift or Extrinsic corrects it">Homography</figcaption>
    <div class="tile">
      <svg :viewBox="box" preserveAspectRatio="xMidYMid meet" role="img" aria-label="The frame of each fovea picture before and after its homography">
        <rect class="frame" :width="size.width" :height="size.height" />
        <template v-for="{ role, points } in outlines" :key="role"><polygon v-if="points" :points="points" :stroke="THEME[role]" /></template>
      </svg>
      <div class="placements">
        <div v-for="p in placements" :key="p.role" class="placement" :class="{ none: p.none }">
          <UiCameraMark :role="p.role" />
          <span class="offset" :title="`${ROLE[p.role]}: offset of the picture’s first corner, across and down, fovea px`"><b>{{ p.x }}</b><b>{{ p.y }}</b> px</span>
          <span :title="`${ROLE[p.role]}: size of the picture`"><b>{{ p.scale }}</b> ×</span>
          <span :title="`${ROLE[p.role]}: turn of the picture, clockwise`"><b>{{ p.turn }}</b> °</span>
        </div>
      </div>
      <div class="matrices">
        <div v-for="role in EYES" :key="role" class="matrix" :title="`${ROLE[role]} homography`">
          <UiCameraMark :role="role" />
          <span v-for="i in 9" :key="i" :class="{ none: !projection[role] }">{{ projection[role] ? signed(projection[role]!.H[i - 1]!) : "—" }}</span>
        </div>
      </div>
    </div>
  </figure>
</template>

<style scoped>
figure { margin: 0; inline-size: 100%; }
figcaption { block-size: var(--h-caption); line-height: var(--h-caption); }
.tile { container-type: inline-size; box-sizing: border-box; aspect-ratio: 4 / 3; display: flex; flex-direction: column; background: var(--bg-panel-alt); border: 1px solid var(--border); }
svg { flex: 1; min-block-size: 0; inline-size: 100%; }
svg > * { fill: none; stroke-width: 1.5px; vector-effect: non-scaling-stroke; }
polygon:nth-of-type(1) { stroke-width: 3px; } /* seen where the other covers it */
.frame { stroke: var(--text-faint); stroke-dasharray: 4 4; }
.placements { flex: none; display: grid; justify-content: center; padding: 0 var(--sp-8) var(--sp-4); }
.placement { display: grid; grid-template-columns: 2ch 17ch 7ch 8ch; column-gap: var(--sp-12); font-size: var(--fs-label); line-height: var(--h-table-row); color: var(--text-muted); text-align: end; font-variant-numeric: tabular-nums; }
.placement > :first-child { text-align: start; }
.placement > span b { color: var(--text-strong); font-weight: var(--fw-strong); }
.placement.none > span b { color: inherit; }
.offset b { display: inline-block; inline-size: 7ch; }
.matrices { flex: none; display: flex; justify-content: space-between; padding: 0 var(--sp-8) var(--sp-4); }
.matrix { display: grid; grid-template-columns: 2ch repeat(3, 7ch); font-size: var(--fs-label); line-height: var(--h-table-row); text-align: end; font-variant-numeric: tabular-nums; }
.matrix > :first-child { grid-row: span 3; text-align: start; }
@container (width < 300px) {
  .placement { column-gap: var(--sp-4); }
  .matrices { flex-direction: column; align-items: center; gap: var(--sp-4); }
}
.none { color: var(--text-faint); }
</style>
