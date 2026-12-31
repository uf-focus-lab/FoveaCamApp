<script setup lang="ts">
import { computed, useTemplateRef } from "vue";
import type { Point, Point2d, Size } from "core/Geometry";
import type { Undistort } from "core/Vision";
import { deg } from "@lib/util/math";
import { useOverlayUnits } from "@src/composables/overlay-units";

const props = defineProps<{
  cursor: (Point & Partial<Size>) | null;
  undistort?: Undistort | null;
  // Pre-resolved angle (radians) for the degree label — for callers that no
  // longer hold an `Undistort` locally (orchestrator-migrated modules).
  // Takes precedence over `undistort` when present.
  angle?: Point2d | null;
  color?: string;
  box?: "rect" | "circle" | "dot";
  size?: number;
}>();

const px = useOverlayUnits(useTemplateRef<SVGGElement>("group"));
const LABEL_PX = 11;

const x = computed(() => props.cursor?.x ?? 0);
const y = computed(() => props.cursor?.y ?? 0);
const w = computed(() => props.cursor?.width ?? 0);
const h = computed(() => props.cursor?.height ?? 0);
const r = computed(() => {
  const { width = 0, height = 0 } = props.cursor ?? {};
  return Math.min(width, height) * 0.01 * (props.size ?? 1);
});
const a = computed(() => {
  if (!props.cursor) return null;
  if (props.angle) return { x: deg(props.angle.x), y: deg(props.angle.y) };
  const { undistort: u } = props;
  if (!u) return null;
  const [angle] = u.angular([props.cursor], true);
  return {
    x: deg(angle.x),
    y: deg(angle.y),
  };
});
</script>

<template>
  <g v-if="cursor" ref="group">
    <line
      v-if="x > r"
      :x1="0"
      :y1="y"
      :x2="x - r"
      :y2="y"
      :stroke="color ?? 'red'"
      :stroke-width="r * 0.2"
    />
    <line
      v-if="x + r < w"
      :x1="x + r"
      :y1="y"
      :x2="w"
      :y2="y"
      :stroke="color ?? 'red'"
      :stroke-width="r * 0.2"
    />
    <line
      v-if="y > r"
      :x1="x"
      :y1="0"
      :x2="x"
      :y2="y - r"
      :stroke="color ?? 'red'"
      :stroke-width="r * 0.2"
    />
    <line
      v-if="y + r < h"
      :x1="x"
      :y1="y + r"
      :x2="x"
      :y2="h"
      :stroke="color ?? 'red'"
      :stroke-width="r * 0.2"
    />
    <template v-if="a && px">
      <text
        :x="x < w / 2 ? x + 4 * px : x - 4 * px"
        :y="2 * px"
        :fill="color ?? 'red'"
        class="angle"
        :font-size="LABEL_PX * px"
        :stroke-width="2 * px"
        :text-anchor="x < w / 2 ? 'start' : 'end'"
        dominant-baseline="hanging"
        >{{ a.x.toFixed(2) }}°</text
      >
      <text
        :x="2 * px"
        :y="y < h / 2 ? y + 4 * px : y - 4 * px"
        :fill="color ?? 'red'"
        class="angle"
        :font-size="LABEL_PX * px"
        :stroke-width="2 * px"
        text-anchor="start"
        :dominant-baseline="y < h / 2 ? 'hanging' : 'auto'"
        >{{ a.y.toFixed(2) }}°</text
      >
    </template>
    <rect
      v-if="box === 'rect'"
      :x="x - r * 2"
      :y="y - r * 2"
      :width="r * 4"
      :height="r * 4"
      :stroke="color ?? 'red'"
      :stroke-width="r * 0.2"
      fill="none"
    />
    <circle
      v-if="box === 'circle'"
      :cx="x"
      :cy="y"
      :r="r * 2"
      :stroke="color ?? 'red'"
      :stroke-width="r * 0.2"
      fill="none"
    />
    <circle
      v-if="box === 'dot'"
      :cx="x"
      :cy="y"
      :r="r * 0.6"
      :fill="color ?? 'red'"
    />
  </g>
</template>

<style scoped>
/* A dark edge of 1 px, over any picture. */
.angle { paint-order: stroke; stroke: var(--bg-canvas); stroke-linejoin: round; }
</style>
