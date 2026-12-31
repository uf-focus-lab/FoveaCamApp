<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Extrinsic-calibration visualizer. A VIRTUAL STREAM — no frame buffers: it
  draws, at the camera's aspect ratio,
  every recorded datapoint's OBSERVED corner points (dots) against the
  INVERSE-PROJECTED corners the calibration solve expects (crosses), joined by a
  faint error segment so the reprojection residual reads at a glance. The
  projection math is the SHARED pure `@lib/calibration-visualizer` (the same
  construction `findPinholeProjection` fits) — no camera math is reimplemented,
  and it stays core-free so this renders in any renderer window.

  ONE component, TWO hosts: the Settings window's "Inspect" opens it in a panel
  (default), and a live calibrate-extrinsic
  view mounts the SAME component with `overlay` (transparent background, no
  chrome) on top of its stream when the overlay toggle targets its camera.
-->
<script setup lang="ts">
import { computed } from "vue";
import { projectDataset, viewBoxFor } from "@lib/calibration-visualizer";
import type { ExtrinsicDataset } from "@lib/camera-config";
import CalibrationMarks from "./CalibrationMarks.vue";

const props = withDefaults(
  defineProps<{
    /** The record's immutable inner datapoint array. */
    dataset: ExtrinsicDataset;
    /** The datapoints were computed from a solve, not captured. */
    computed?: boolean;
    /** Camera sensor size (true aspect ratio); falls back to the data bounds. */
    sensorSize?: { width: number; height: number } | null;
    /** Overlay mode: transparent background + no legend/chrome (mount over a
     *  live stream). */
    overlay?: boolean;
    /** Per-record base color for the observed marks. */
    color?: string;
  }>(),
  { sensorSize: null, overlay: false, color: "var(--accent-bright)" },
);

const proj = computed(() => projectDataset(props.dataset));
const vb = computed(() => viewBoxFor(proj.value, props.sensorSize));
const viewBox = computed(
  () => `${vb.value.x} ${vb.value.y} ${vb.value.width} ${vb.value.height}`,
);
const stroke = computed(() => Math.max(vb.value.width, vb.value.height) / 900);
const source = computed(() => (props.computed ? "Computed" : "Observed"));
const projColor = "var(--warn)";
</script>

<template>
  <div class="cal-viz" :class="{ overlay }">
    <svg
      :viewBox="viewBox"
      preserveAspectRatio="xMidYMid meet"
      class="cal-svg"
      role="img"
      :aria-label="`${source} versus projected calibration corners`"
    >
      <!-- Sensor frame (only when a real sensor size is known). -->
      <rect
        v-if="sensorSize"
        :x="vb.x"
        :y="vb.y"
        :width="vb.width"
        :height="vb.height"
        class="frame"
        :stroke-width="stroke * 2"
        fill="none"
      />
      <!-- Shared observed-vs-projected marks (same component the live overlay
           mounts inside a StreamView slot). -->
      <CalibrationMarks :dataset="dataset" :computed="props.computed" :color="color" :proj-color="projColor" />
    </svg>
    <div v-if="!overlay" class="legend">
      <span class="li"><span class="swatch dot" :style="{ background: color }"></span>{{ source }}</span>
      <span class="li"><span class="swatch cross" :style="{ color: projColor }">+</span>Projected</span>
      <span class="rms">RMS {{ proj.rms.toFixed(2) }} px · {{ proj.points.length }} pts</span>
    </div>
  </div>
</template>

<style scoped lang="scss">
.cal-viz {
  display: flex;
  flex-direction: column;
  gap: var(--sp-6);
  width: 100%;
  height: 100%;
  min-height: 0;

  &.overlay {
    // Overlay-on-live: no chrome, fill the host, don't intercept pointer events.
    gap: 0;
    pointer-events: none;
  }
}

.cal-svg {
  flex: 1;
  min-height: 0;
  width: 100%;
  background: var(--bg-app);
  border-radius: var(--radius);

  .overlay & {
    background: transparent;
  }

  .frame {
    stroke: var(--border-muted);
  }
}

.legend {
  display: flex;
  align-items: center;
  gap: var(--sp-8);
  flex-wrap: wrap;
  color: var(--text-muted);
  font-size: var(--fs-label);

  .li {
    display: flex;
    align-items: center;
    gap: var(--sp-4);
  }
  .swatch {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 12px;
    height: 12px;
    &.dot {
      border-radius: 50%;
    }
    &.cross {
      font-weight: var(--fw-strong);
    }
  }
  .rms {
    margin-left: auto;
    color: var(--text-faint);
    font-variant-numeric: tabular-nums;
  }
}
</style>
