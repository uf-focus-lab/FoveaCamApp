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
import { formatNumber, type FormatNumberOptions } from "@lib/util";
import { createMat } from "@lib/mat";
import type { Point2d } from "core/Geometry";
import { calibrateDistortion } from "./contract";
import Recording from "@src/record";
import Capture from "@src/capture";
import StreamView from "@src/components/StreamView.vue";
import "@src/layouts/camera-row.css";
import "@src/ui/controls.css";
import { statusOver } from "@lib/motion-status";
import { refusalTitle } from "@src/components/controller-status";
import FollowTag from "@src/components/FollowTag.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiRow from "@src/ui/UiRow.vue";
import MarkerTargetInputs from "@src/components/MarkerTargetInputs.vue";
import Matrix from "@src/components/Matrix.vue";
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

const marker_zoom = ref(1.0);
// Live per-triple baseline: the L/R marker pair sits at ±baseline/2, resolved
// reactively from the triple's `baseline_mm` (legacy app value, else 200).
const baseline = useTripleBaseline(() => state.configPath);

function formatPos(pos?: Point2d): string {
  if (!pos) return "X ---.--V, Y ---.--V";
  const options: FormatNumberOptions = { unit: "V", plusSign: true, decimals: 2, digitsBeforePoint: 3 };
  return `X ${formatNumber(pos.x, options)}, Y ${formatNumber(pos.y, options)}`;
}

function toMat(H: number[]) {
  const m = createMat(Float64Array, [3, 3]);
  m.set(H);
  return m;
}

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
          <FollowTag :status="statusOver(telemetry.motion_status, 'L')" @follow="session.call('follow', undefined)" />
          <StateGlyph v-if="telemetry.refused.L && !statusOver(telemetry.motion_status, 'L')" state="fault" :title="refusalTitle(telemetry.refused.L)" />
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
        <UiRow label="Mirror"><template #value><span class="volts">{{ formatPos(telemetry.mirror?.left) }}</span></template></UiRow>
      </div>
      <StreamView class="stream" title="Homography Projection" :feed="frameProjL" :theme="THEME.L">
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
      <div class="rows ui-controls native-controls">
        <MarkerTargetInputs :session="session" role="C" :detected="!!telemetry.detection.C" />
        <UiRow label="Marker Size"><UiNumberField v-model="app_config.cal_marker_size_mm" label="Marker size" unit="mm" :min="1" :max="1000" :step="1" :digits="1" /></UiRow>
        <UiRow label="Marker Zoom"><UiNumberField v-model="marker_zoom" label="Marker zoom" unit="×" :min="0.1" :max="10" :step="0.1" :digits="1" /></UiRow>
      </div>
      <div class="homographies">
        <template v-for="role in (['L', 'R'] as const)" :key="role">
          <figure v-if="telemetry.projection[role]" :title="`${ROLE[role]} homography`">
            <figcaption :style="{ color: THEME[role] }">{{ role }}</figcaption>
            <Matrix :mat="toMat(telemetry.projection[role]!.H)" :round="2" />
          </figure>
        </template>
      </div>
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
          <FollowTag :status="statusOver(telemetry.motion_status, 'R')" @follow="session.call('follow', undefined)" />
          <StateGlyph v-if="telemetry.refused.R && !statusOver(telemetry.motion_status, 'R')" state="fault" :title="refusalTitle(telemetry.refused.R)" />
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
        <UiRow label="Mirror"><template #value><span class="volts">{{ formatPos(telemetry.mirror?.right) }}</span></template></UiRow>
      </div>
      <StreamView class="stream" title="Homography Projection" :feed="frameProjR" :theme="THEME.R">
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
  --w-number: var(--w-select); /* "1000.0 mm" */
  /* Two captions and the rows between the pictures. */
  --picture-column: calc(2 * var(--sp-8) + 2 * var(--h-caption) + 3 * var(--sp-4) + var(--sp-2) + var(--h-control) + var(--h-row));
}
.rows { display: grid; gap: var(--sp-2); inline-size: 100%; margin-block: var(--sp-4); }
.homographies { display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--sp-4); inline-size: 100%; margin-block-start: var(--sp-4); }
figure { margin: 0; }
figcaption { block-size: var(--h-row); font-size: var(--fs-label); line-height: var(--h-row); font-weight: 600; }
.volts { white-space: pre; }
</style>
