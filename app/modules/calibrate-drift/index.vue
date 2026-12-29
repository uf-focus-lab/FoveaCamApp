<!-- Per-fovea drift measurement over the calibrate-drift session; the pads
     show and pin each eye's mirror angle. -->
<script setup lang="ts">
import { usePendingWrites } from "@src/components/controller-session";
import PendingWrites from "@src/components/PendingWrites.vue";
import { computed } from "vue";
import { THEME } from "@lib/camera-config";
import { useAppConfig } from "@lib/config";
import { refusalOf } from "@lib/mirror-refusal";
import { statusOver } from "@lib/motion-status";
import { useTripleBaseline } from "@lib/triple-baseline";
import { useSession, usePipeView, usePidOverride } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { calibrateDrift } from "./contract";
import Recording from "@src/record";
import Capture from "@src/capture";
import TripleStage from "@src/components/TripleStage.vue";
import MirrorPad from "@src/components/MirrorPad.vue";
import PosPad, { type Pos } from "@src/components/PosPad.vue";
import { waitingForCameras } from "@src/components/not-ready";
import MarkerTargetInputs from "@src/components/MarkerTargetInputs.vue";
import FollowTag from "@src/components/FollowTag.vue";
import Drift from "./Drift.vue";
import SelfCalibrateStrip from "./SelfCalibrateStrip.vue";
import ResidualArrows from "./ResidualArrows.vue";
import RemoteCanvasTeleport from "@src/components/RemoteCanvasTeleport.vue";
import Marker from "@src/graphics/Marker.vue";
import CrossHair from "@src/graphics/CrossHair.vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiButton from "@src/ui/UiButton.vue";
import "@src/ui/native-controls.css";
import { NO_FIELD } from "./self-calibrate-view";
import { driftUpdatable, noMarker } from "./drift-gate";
import type { Point2d } from "core/Geometry";

const app_config = await useAppConfig();
const session = useSession(calibrateDrift, "calibrate-drift");
const { state, telemetry } = session;
new Recording(session, "calibrate-drift");
new Capture(session, "calibrate-drift");

function delta(derived: Point2d | null, saved: Point2d | null): Point2d | null {
  if (!derived) return null;
  return { x: derived.x - (saved?.x ?? 0), y: derived.y - (saved?.y ?? 0) };
}
const measuring = computed(() => telemetry.selfCalibration.phase !== "idle");
const updatable = computed(() => ({
  L: !measuring.value && driftUpdatable(telemetry.derived.L, telemetry.saved.L),
  R: !measuring.value && driftUpdatable(telemetry.derived.R, telemetry.saved.R),
}));

const pipe = (role: "L" | "C" | "R") =>
  usePipeView(() => (state.serials?.[role] ? nodeId.convert(state.serials[role]) : null));
const frames = { L: pipe("L"), C: pipe("C"), R: pipe("R") };
const streams = computed(() => ({ L: frames.L.value, C: frames.C.value, R: frames.R.value }));
const points = computed(() => ({
  L: telemetry.detection.L?.points,
  C: telemetry.detection.C?.points,
  R: telemetry.detection.R?.points,
}));

const marker_size = computed(() => app_config.cal_marker_size_mm);
const center_marker_size = computed(() => marker_size.value * app_config.cal_marker_ratio);
const baseline = useTripleBaseline(() => state.configPath);

// Dragging a pad pins that eye's servo output; release resumes the servo.
const override = {
  L: usePidOverride<typeof calibrateDrift, Pos>(session, { stateKey: "pidOverrideL", command: "pidOverrideL" }),
  R: usePidOverride<typeof calibrateDrift, Pos>(session, { stateKey: "pidOverrideR", command: "pidOverrideR" }),
};
const DEG = 180 / Math.PI;
const degrees = (p: Pos | null | undefined): Pos | null => (p ? { x: p.x * DEG, y: p.y * DEG } : null);
const radians = (p: Pos | null): Pos | null => (p ? { x: p.x / DEG, y: p.y / DEG } : null);
const eyePos = (role: "L" | "R") => degrees(role === "L" ? telemetry.mirror?.left : telemetry.mirror?.right);
const pendingWrites = usePendingWrites();
const FALLBACK_HALF_FIELD_RAD = 0.35;
/** Pad half extent (°): the wide camera's half field. */
const padLim = computed(() => (telemetry.field ?? FALLBACK_HALF_FIELD_RAD) * DEG);
/** Why the pads are off. */
const padBlock = computed(() => waitingForCameras(telemetry) ?? (telemetry.field ? undefined : NO_FIELD));
const update = (role: "L" | "R" | "ALL") => session.call("updateDrift", { role });
</script>

<template>
  <TripleStage class="ui-controls native-controls" :streams="streams" :points="points" dock-key="calibrate-drift">
    <template #caption="{ role }"><FollowTag v-if="role !== 'C'" :status="statusOver(telemetry.motion_status, role)" @follow="session.call('follow', undefined)" /></template>
    <template #overlay="{ role }">
      <ResidualArrows v-if="role === 'C'" :residuals="telemetry.selfCalibration.residuals" />
    </template>
    <template #under="{ role }">
      <MarkerTargetInputs :session="session" :role="role" :detected="!!telemetry.detection[role]" />
      <template v-if="role !== 'C'">
        <Drift :drift="telemetry.derived[role]">Derived</Drift>
        <Drift :drift="delta(telemetry.derived[role], telemetry.saved[role])">Change</Drift>
        <div class="pad">
          <MirrorPad :refused="refusalOf(telemetry.motion_status, role)" :short="null" :waiting="padBlock">
            <PosPad :pos="padBlock ? null : eyePos(role)" :lim="padLim" unit="°" :digits="2" :step="0.5"
              :color="THEME[role]" :aria-label="`${role === 'L' ? 'Left' : 'Right'} mirror angle`" @select="(p) => (override[role].value = radians(p))" />
          </MirrorPad>
        </div>
      </template>
      <template v-else>
        <div class="actions">
          <UiButton :disabled="!updatable.L" :title="noMarker('L', telemetry.detection) ?? 'Save the left drift'" @click="update('L')">Save L</UiButton>
          <UiButton variant="primary" :disabled="!updatable.L || !updatable.R" :title="noMarker('ALL', telemetry.detection) ?? 'Save both drifts'"
            @click="update('ALL')">Save both</UiButton>
          <UiButton :disabled="!updatable.R" :title="noMarker('R', telemetry.detection) ?? 'Save the right drift'" @click="update('R')">Save R</UiButton>
          <PendingWrites :count="pendingWrites" />
        </div>
        <Drift :drift="telemetry.saved.L">Saved L</Drift>
        <Drift :drift="telemetry.saved.R">Saved R</Drift>
        <SelfCalibrateStrip :session="session" />
      </template>
    </template>
    <template #dock>
      <div class="options">
        <RangeSlider v-model="app_config.cal_marker_size_mm" label="Marker size" unit="mm" :digits="1" editable
          :min="10" :max="120" :neutral="60" :step="1" />
        <RangeSlider v-model="app_config.cal_marker_ratio" label="Center marker" unit="×" :digits="2" editable
          :min="0.2" :max="1.2" :neutral="1.0" :step="0.02" />
        <RangeSlider v-model="state.servoGain" label="Servo gain" :digits="2" editable
          :min="0.05" :max="1" :neutral="0.5" :step="0.05"
          title="Fraction of the angular marker offset removed per detection" />
      </div>
    </template>
  </TripleStage>
  <RemoteCanvasTeleport>
    <CrossHair :cx="baseline / 2 + marker_size" :cy="center_marker_size" weight="2" />
    <Marker :id="state.targetId.L" :size="marker_size" :cx="-baseline / 2" />
    <Marker :id="state.targetId.R" :size="marker_size" :cx="baseline / 2" />
    <Marker :id="state.targetId.C" :size="center_marker_size" />
  </RemoteCanvasTeleport>
</template>

<style scoped>
.pad {
  align-self: center;
  inline-size: min(100%, 180px);
}
.actions {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr)) auto;
  align-items: center;
  gap: 8px;
}
@media (max-width: 1000px) {
  .actions { gap: 4px; }
  .actions > :deep(button) { padding-inline: 2px; font-size: 12px; }
}
.options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 8px 16px;
  --range-slider-height: 24px;
}
</style>
