<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Projector-alignment/homography validation — a thin client over the
  `calibrate-distortion` session (three marker trackers, a continuous mirror
  point-at-marker loop, live per-fovea homography previews).
-->
<script setup lang="ts">
import UiNumberField from "@src/ui/UiNumberField.vue";
import "@src/ui/native-controls.css";
import { computed, ref } from "vue";
import { ROLE, THEME } from "@lib/camera-config";
import { useAppConfig } from "@lib/config";
import { useTripleBaseline } from "@lib/triple-baseline";
import { useSession, usePipeView } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { calibrateDistortion } from "./contract";
import HomographyTile from "./HomographyTile.vue";
import Recording from "@src/record";
import Capture from "@src/capture";
import StreamView from "@src/components/StreamView.vue";
import "@src/layouts/camera-row.css";
import "@src/ui/controls.css";
import { statusOver } from "@lib/motion-status";
import { refusalTitle } from "@src/components/controller-status";
import { useOutputOff } from "@src/components/controller-session";
import FollowTag from "@src/components/FollowTag.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiRow from "@src/ui/UiRow.vue";
import MarkerTargetInputs from "@src/components/MarkerTargetInputs.vue";
import RemoteCanvasTeleport from "@src/components/RemoteCanvasTeleport.vue";
import Marker from "@src/graphics/Marker.vue";

const app_config = await useAppConfig();
const session = useSession(calibrateDistortion, "calibrate-distortion");
const { state, telemetry } = session;
// Title-bar RecordButton + camera-icon Capture toggle (shared facades).
new Recording(session, "calibrate-distortion");
new Capture(session, "calibrate-distortion");

// The native brick passes frames through until its first fit. Bind the
// projection previews once a fit is available for the corresponding eye.
const frameProjL = usePipeView(() =>
  telemetry.projection.L && state.serials?.L ? nodeId.undistort(state.serials.L) : null,
);
const frameProjR = usePipeView(() =>
  telemetry.projection.R && state.serials?.R ? nodeId.undistort(state.serials.R) : null,
);
const frameL = usePipeView(() =>
  state.serials?.L ? nodeId.convert(state.serials.L) : null,
);
const frameC = usePipeView(() =>
  state.serials?.C ? nodeId.convert(state.serials.C) : null,
);
const frameR = usePipeView(() =>
  state.serials?.R ? nodeId.convert(state.serials.R) : null,
);

const outputOff = useOutputOff();
/** What an eye's picture shows: the output being off first, as the other windows do. */
const statusOf = (eye: "L" | "R") => outputOff.value ?? statusOver(telemetry.motion_status, eye);

/** A fovea picture; both cameras are of one model. */
const frame = computed(() => {
  const [height, width] = frameL.value?.shape ?? frameR.value?.shape ?? [3, 4];
  return { width: width!, height: height! };
});
const marker_zoom = ref(1.0);
// Live per-triple baseline: the L/R marker pair sits at ±baseline/2, resolved
// reactively from the triple's `baseline_mm` (legacy app value, else 200).
const baseline = useTripleBaseline(() => state.configPath);

const signed = (value: number) => `${value < 0 ? "−" : "+"}${Math.abs(value).toFixed(2)}`;
const volts = (value?: number) => (value === undefined ? "—" : `${signed(value)} V`);

</script>

<template>
  <div class="camera-row cameras">
    <div class="view">
      <StreamView
        class="stream"
        :class="{ 'ui-refused': telemetry.refused.L }"
        :title="ROLE.L"
        :feed="frameL"
        :theme="THEME.L"
      >
        <template #title>
          <FollowTag :status="statusOf('L')" @follow="session.call('follow', undefined)" />
          <StateGlyph v-if="telemetry.refused.L && !statusOf('L')" state="fault" :title="refusalTitle(telemetry.refused.L)" />
        </template>
        <circle
          v-for="(p, i) in telemetry.detection.L?.points ?? []"
          :key="i"
          :cx="p.x"
          :cy="p.y"
          r="4"
          :fill="THEME.L"
        />
      </StreamView>
      <div class="rows">
        <MarkerTargetInputs :session="session" role="L" :detected="!!telemetry.detection.L" />
        <UiRow label="Mirror" aligned><template #value><span class="axis">X {{ volts(telemetry.mirror?.left.x) }}</span><span class="axis">Y {{ volts(telemetry.mirror?.left.y) }}</span></template></UiRow>
      </div>
      <StreamView class="stream" :title="`${ROLE.L} projected`" :feed="frameProjL" :theme="THEME.L">
        <circle
          v-for="(p, i) in telemetry.projection.L?.points ?? []"
          :key="i"
          :cx="p.x"
          :cy="p.y"
          r="4"
          :fill="THEME.L"
        />
      </StreamView>
    </div>
    <div class="view">
      <StreamView class="stream" :title="ROLE.C" :feed="frameC" :theme="THEME.C">
        <circle
          v-for="(p, i) in telemetry.detection.C?.points ?? []"
          :key="i"
          :cx="p.x"
          :cy="p.y"
          r="4"
          :fill="THEME.C"
        />
      </StreamView>
      <div class="rows settings ui-controls native-controls">
        <MarkerTargetInputs :session="session" role="C" :detected="!!telemetry.detection.C" />
        <div class="sizes"><UiRow label="Marker size"><UiNumberField v-model="app_config.cal_marker_size_mm" label="Marker size" unit="mm" :min="1" :max="1000" :step="1" :digits="1" /></UiRow>
        <UiRow inline label="Fovea marker" title="How much larger the fovea markers are drawn, and the center marker smaller"><UiNumberField v-model="marker_zoom" label="Fovea marker" unit="×" :min="0.1" :max="10" :step="0.1" :digits="2" /></UiRow></div>
      </div>
      <HomographyTile :projection="telemetry.projection" :size="frame" />
    </div>
    <div class="view">
      <StreamView
        class="stream"
        :class="{ 'ui-refused': telemetry.refused.R }"
        :title="ROLE.R"
        :feed="frameR"
        :theme="THEME.R"
      >
        <template #title>
          <FollowTag :status="statusOf('R')" @follow="session.call('follow', undefined)" />
          <StateGlyph v-if="telemetry.refused.R && !statusOf('R')" state="fault" :title="refusalTitle(telemetry.refused.R)" />
        </template>
        <circle
          v-for="(p, i) in telemetry.detection.R?.points ?? []"
          :key="i"
          :cx="p.x"
          :cy="p.y"
          r="4"
          :fill="THEME.R"
        />
      </StreamView>
      <div class="rows">
        <MarkerTargetInputs :session="session" role="R" :detected="!!telemetry.detection.R" />
        <UiRow label="Mirror" aligned><template #value><span class="axis">X {{ volts(telemetry.mirror?.right.x) }}</span><span class="axis">Y {{ volts(telemetry.mirror?.right.y) }}</span></template></UiRow>
      </div>
      <StreamView class="stream" :title="`${ROLE.R} projected`" :feed="frameProjR" :theme="THEME.R">
        <circle
          v-for="(p, i) in telemetry.projection.R?.points ?? []"
          :key="i"
          :cx="p.x"
          :cy="p.y"
          r="4"
          :fill="THEME.R"
        />
      </StreamView>
    </div>
  </div>
  <RemoteCanvasTeleport>
    <Marker :id="state.targetId.L" :size="app_config.cal_marker_size_mm * marker_zoom" :cx="-baseline / 2" />
    <Marker :id="state.targetId.R" :size="app_config.cal_marker_size_mm * marker_zoom" :cx="baseline / 2" />
    <Marker :id="state.targetId.C" :size="app_config.cal_marker_size_mm / marker_zoom" />
  </RemoteCanvasTeleport>
</template>

<style scoped>
.cameras {
  /* Two captions and the rows between the pictures. */
  --picture-column: calc(2 * var(--sp-8) + 2 * var(--h-caption) + 3 * var(--sp-4) + var(--sp-2) + 2 * var(--h-control));
}
.rows { display: grid; gap: var(--sp-2); inline-size: 100%; margin-block: var(--sp-4); }
.sizes { display: flex; gap: var(--sp-8); }
/* Two numbers side by side are cut there: one below the other, and the second pictures stay in line. */
@media (max-width: 1000px) {
  .cameras { --picture-column: calc(2 * var(--sp-8) + 2 * var(--h-caption) + 3 * var(--sp-4) + 2 * var(--sp-2) + 3 * var(--h-control)); }
  .rows { align-content: start; min-block-size: calc(3 * var(--h-control) + 2 * var(--sp-2)); }
  .sizes { display: grid; gap: var(--sp-2); }
}
.axis { display: inline-block; inline-size: 12ch; }
</style>
