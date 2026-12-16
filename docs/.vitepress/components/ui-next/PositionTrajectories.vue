<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue';
import UiButton from '../../../../app/src/ui/UiButton.vue';
import UiPosView, { type Position } from '../../../../app/src/ui/UiPosView.vue';

// Sample per-eye voltage projections of a serpentine set-point table.
const waypoints: Position[] = [
  { x: -146, y: -107 }, { x: -49, y: -116 }, { x: 48, y: -123 }, { x: 141, y: -126 },
  { x: 152, y: -7 }, { x: 53, y: -5 }, { x: -49, y: 0 }, { x: -153, y: 9 },
  { x: -157, y: 126 }, { x: -53, y: 122 }, { x: 52, y: 118 }, { x: 154, y: 115 },
];
const waypoint = ref(2);
const rasterPosition = ref<Position>({ x: -.5, y: -119.5 });
const target = computed(() => waypoints[waypoint.value]);
const playing = ref(false);
let frame: number | undefined;

function vertices(points: Position[]) {
  return points.map(({ x, y }) => `${x},${y}`).join(' ');
}

function stopRaster() {
  if (frame !== undefined) cancelAnimationFrame(frame);
  frame = undefined;
  playing.value = false;
}

function nextWaypoint() {
  waypoint.value = (waypoint.value + 1) % waypoints.length;
  const from = rasterPosition.value;
  const to = target.value;
  const start = performance.now();
  function advance(now: number) {
    const elapsed = now - start;
    const t = Math.min(1, elapsed / 420);
    rasterPosition.value = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
    if (elapsed < 670) {
      frame = requestAnimationFrame(advance);
    } else if (playing.value && waypoint.value < waypoints.length - 1) {
      nextWaypoint();
    } else {
      stopRaster();
    }
  }
  frame = requestAnimationFrame(advance);
}

function toggleRaster() {
  if (playing.value) {
    stopRaster();
    return;
  }
  stopRaster();
  waypoint.value = waypoints.length - 1;
  rasterPosition.value = waypoints[0];
  playing.value = true;
  nextWaypoint();
}

function stepRaster() {
  stopRaster();
  nextWaypoint();
}

function steerRaster(pos: Position) {
  stopRaster();
  rasterPosition.value = pos;
}

onBeforeUnmount(stopRaster);

// The recording overlay connects saved voltage poses in capture order and
// appends the latest applied pose, which can move between saved records.
const saved = shallowRef<Position[]>([
  { x: -144, y: 99 }, { x: -132, y: 27 }, { x: -70, y: -41 },
  { x: 21, y: -86 }, { x: 86, y: -54 }, { x: 109, y: 24 },
]);
const liveSamples: Position[] = [
  { x: 64, y: 93 }, { x: -12, y: 124 }, { x: -86, y: 91 }, { x: -115, y: 144 },
  { x: 18, y: 155 }, { x: 147, y: 98 }, { x: 153, y: -18 }, { x: 100, y: -133 },
];
const sampleIndex = ref(0);
const live = computed(() => liveSamples[sampleIndex.value]);
const recording = computed(() => [...saved.value, live.value]);
const hovered = ref<number>();
const focused = ref<number>();
const inspected = computed(() => hovered.value ?? focused.value);
const canRecord = computed(() => saved.value.at(-1) !== live.value);

function advanceSample() {
  sampleIndex.value = (sampleIndex.value + 1) % liveSamples.length;
}

function saveRecord() {
  if (canRecord.value) saved.value = [...saved.value, live.value];
}
</script>

<template>
  <div class="position-trajectories">
    <section class="trajectory-example trajectory-raster">
      <h3>Manual Control raster</h3>
      <UiPosView :pos="rasterPosition" tone="left" interactive label="Manual Control raster position"
        @move="steerRaster">
        <polyline class="trace" :points="vertices(waypoints)" vector-effect="non-scaling-stroke" />
        <circle v-for="(point, i) in waypoints" :key="i" class="waypoint"
          :cx="point.x" :cy="point.y" r="5" />
        <template #top>
          <circle class="selected-waypoint" :cx="target.x" :cy="target.y" r="21" vector-effect="non-scaling-stroke" />
        </template>
      </UiPosView>
      <div class="trajectory-controls">
        <UiButton @click="toggleRaster">{{ playing ? 'Stop raster' : 'Play raster' }}</UiButton>
        <UiButton @click="stepRaster">Next waypoint</UiButton>
        <span class="trajectory-count">Waypoint {{ waypoint + 1 }} / {{ waypoints.length }}</span>
      </div>
    </section>
    <section class="trajectory-example trajectory-calibration">
      <h3>Extrinsic calibration recording</h3>
      <UiPosView :pos="live" tone="right" label="Extrinsic calibration live applied position">
        <polyline class="trace" :points="vertices(recording)" vector-effect="non-scaling-stroke" />
        <circle v-for="(point, i) in saved" :key="i" class="waypoint"
          :cx="point.x" :cy="point.y" r="5" />
        <circle v-if="inspected !== undefined" class="selected-waypoint"
          :cx="saved[inspected].x" :cy="saved[inspected].y" r="15" vector-effect="non-scaling-stroke" />
      </UiPosView>
      <div class="trajectory-controls">
        <UiButton @click="advanceSample">Next live pose</UiButton>
        <UiButton :disabled="!canRecord" @click="saveRecord">Record pose</UiButton>
      </div>
      <div class="trajectory-records" aria-label="Saved poses">
        <UiButton v-for="(_, i) in saved" :key="i" variant="quiet" :aria-label="`Inspect saved pose ${i + 1}`"
          @mouseenter="hovered = i" @mouseleave="hovered = undefined"
          @focus="focused = i" @blur="focused = undefined">{{ i + 1 }}</UiButton>
      </div>
    </section>
  </div>
</template>

<style scoped>
.position-trajectories {
  display: flex;
  flex-wrap: wrap;
  align-items: start;
  gap: 24px;
  border-block-start: 1px solid var(--ui-border);
  margin-block-start: 18px;
  padding-block-start: 14px;
}
.trajectory-example { flex: 0 1 264px; min-inline-size: 0; }
.trajectory-example h3 {
  margin: 0 0 7px;
  border: 0;
  padding: 0;
  color: var(--ui-muted);
  font: 550 12px/16px system-ui, sans-serif;
}
.trajectory-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-block-size: var(--ui-control-height);
}
.trajectory-raster .trajectory-controls button:first-child { min-inline-size: 75px; }
.trajectory-count { color: var(--ui-muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.trajectory-records { display: flex; align-items: center; gap: 3px; overflow-x: auto; }
.trace {
  fill: none;
  stroke: color-mix(in srgb, var(--pos-accent), var(--pos-text) 30%);
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-opacity: .58;
  stroke-width: 1.25;
}
.waypoint { fill: var(--pos-accent); fill-opacity: .75; }
.selected-waypoint { fill: none; stroke: var(--pos-accent); stroke-width: 1.25; }
</style>
