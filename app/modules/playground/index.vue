<script setup lang="ts">
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiRow from "@src/ui/UiRow.vue";
import Marker from "@src/graphics/Marker.vue";
import { computed, ref } from "vue";
import {
  bilinearInterpolate,
  CORNER_OBJ_POINTS,
  getInternalObjectPoints,
  transformPoints,
} from "@lib/projection-geom.js";
import { MARKER_PATTERNS } from "@lib/marker-patterns.generated";
import type { Point2d } from "core/Geometry";
import { radians } from "@lib/util";
import "@src/layouts/camera-row.css";
import RangeSlider from "@src/ui/RangeSlider.vue";
import SetPoints from "@src/set-points";
import SetPointsEditor from "@src/set-points/Editor.vue";
import SetPointsList from "@src/set-points/List.vue";
import { Scale } from "@lib/util/math";
import RemoteCanvasTeleport from "@src/components/RemoteCanvasTeleport.vue";

const marker_id = ref(0);
const rx = ref(0);
const ry = ref(0);
const d = ref(1);
const corners = CORNER_OBJ_POINTS;
const obj_points = computed(() => {
  const rows = MARKER_PATTERNS["4X4_50"]![marker_id.value];
  if (!rows) return [];
  const pattern = Object.assign(rows.map((row) => [...row]), { width: rows[0]!.length, height: rows.length });
  return Array.from(getInternalObjectPoints(pattern));
});
function project(corners: Point2d[], internals: Point2d[]) {
  return [...corners, ...bilinearInterpolate(corners, internals)];
}

const points = new SetPoints();
</script>

<template>
  <div class="camera-row">
    <svg viewBox="-1 -1 2 2">
      <Marker :id="marker_id" :cx="0" :cy="0" :size="1" opacity="0.2" />
      <circle
        v-for="(p, i) in project(corners, obj_points)"
        :key="i"
        :cx="p.x"
        :cy="p.y"
        r="0.02"
        fill="yellow"
      />
    </svg>
    <svg viewBox="-1 -1 2 2">
      <circle
        v-for="(p, i) in transformPoints(
          project(corners, obj_points),
          { x: radians(rx), y: radians(ry) },
          d,
        )"
        :key="i"
        :cx="p.x"
        :cy="p.y"
        r="0.02"
        fill="cyan"
      />
    </svg>
    <svg viewBox="-1 -1 2 2">
      <circle
        v-for="(p, i) in transformPoints(
          project(corners, obj_points),
          { x: radians(rx), y: radians(ry) },
          Infinity,
        )"
        :key="i"
        :cx="p.x"
        :cy="p.y"
        r="0.02"
        fill="magenta"
      />
    </svg>
    <div class="controls ui-controls native-controls">
      <UiRow label="Marker ID"><UiNumberField v-model="marker_id" label="Marker ID" :min="0" :step="1" :digits="0" /></UiRow>
      <RangeSlider v-model="rx" :min="-45" :max="45" :step="0.1" :neutral="0">
        <span>Angle X</span>
        <span>{{ rx.toFixed(2) }}°</span>
      </RangeSlider>
      <RangeSlider v-model="ry" :min="-45" :max="45" :step="0.1" :neutral="0">
        <span>Angle Y</span>
        <span>{{ ry.toFixed(2) }}°</span>
      </RangeSlider>
      <RangeSlider v-model="d" :min="1" :max="100" :step="0.1">
        <span>Distance</span>
        <span>{{ d.toFixed(2) }}</span>
      </RangeSlider>
    </div>
    <div class="controls ui-controls native-controls">
      <SetPointsEditor :points="points" />
    </div>
    <div class="controls ui-controls native-controls">
      <SetPointsList :points="points" :unit="['°', '°', Scale.millimeters]" />
    </div>
  </div>
  <RemoteCanvasTeleport>
    <Marker :id="1" :size="60" :cx="-100" />
    <Marker :id="0" :size="60" />
    <Marker :id="2" :size="60" :cx="+100" />
  </RemoteCanvasTeleport>
</template>

<style scoped>
/* Squares in the place of the camera pictures; under them the marker's settings and the set points. */
.camera-row {
  --controls: calc(4 * var(--h-control) + 3 * var(--sp-2));
  --square: min(var(--tile), var(--free) - var(--controls) - 2 * var(--sp-8) - var(--sp-4));
  display: grid;
  align-items: stretch;
  grid-template: var(--square) minmax(var(--controls), 1fr) / repeat(3, var(--square));
  gap: var(--sp-4) var(--sp-8);
  block-size: var(--free);
}
svg {
  box-sizing: border-box;
  inline-size: 100%;
  block-size: 100%;
  border: 1px solid var(--border);
}
.controls { display: flex; flex-direction: column; gap: var(--sp-2); min-inline-size: 0; min-block-size: 0; }
</style>
