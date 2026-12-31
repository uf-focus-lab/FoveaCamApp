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
import Drawer from "@src/components/Drawer.vue";
import "@src/layouts/camera-row.css";
import UiPanel from "@src/ui/UiPanel.vue";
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

const drawer_height = ref(0);
const points = new SetPoints();
</script>

<template>
  <div class="camera-row" :style="{ '--drawer': drawer_height + 'px' }">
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
  </div>
  <Drawer v-model="drawer_height" toggle>
    <UiPanel>
      <SetPointsEditor :points="points" />
    </UiPanel>
    <UiPanel>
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
    </UiPanel>
    <UiPanel>
      <SetPointsList :points="points" :unit="['°', '°', Scale.millimeters]" />
    </UiPanel>
  </Drawer>
  <RemoteCanvasTeleport>
    <Marker :id="1" :size="60" :cx="-100" />
    <Marker :id="0" :size="60" />
    <Marker :id="2" :size="60" :cx="+100" />
  </RemoteCanvasTeleport>
</template>

<style scoped>
/* Squares in the place of the camera pictures. */
.camera-row {
  --beneath: .25;
  --picture-column: calc(2 * var(--sp-8) + var(--sp-12));
}
svg {
  inline-size: var(--tile);
  aspect-ratio: 1;
  box-sizing: border-box;
  border: 1px solid var(--border);
}
</style>
