<!-- Per-fovea drift measurement over the calibrate-drift session; the pads
     show and pin each eye's mirror angle. -->
<script setup lang="ts">
import { useOutputOff, usePendingWrites } from "@src/components/controller-session";
import PendingWrites from "@src/components/PendingWrites.vue";
import { computed } from "vue";
import { THEME } from "@lib/camera-config";
import { useAppConfig } from "@lib/config";
import { refusalOf } from "@lib/mirror-refusal";
import { OUTPUT_OFF, statusOver } from "@lib/motion-status";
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
import MarkerSliders from "@modules/calibrate-extrinsic/MarkerSliders.vue";
import UiButton from "@src/ui/UiButton.vue";
import "@src/ui/native-controls.css";
import { NO_FIELD } from "./self-calibrate-view";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import { driftUpdatable, updateBlock } from "./drift-gate";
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
/** The mirror output is off, as the pads show it, or the session holds the mirrors still. */
const outputOff = useOutputOff();
const halted = computed(() => !!outputOff.value || telemetry.motion_status?.kind === "halted");
/** The servos rest until Follow: the mirrors do not hold the markers. */
const waiting = computed(() => telemetry.motion_status?.kind === "waiting" ? telemetry.motion_status.title : null);
const block = (role: "L" | "R" | "ALL") => updateBlock(role, halted.value, waiting.value, telemetry.detection);
const updatable = computed(() => ({
  L: !measuring.value && !halted.value && !waiting.value && driftUpdatable(telemetry.derived.L, telemetry.saved.L),
  R: !measuring.value && !halted.value && !waiting.value && driftUpdatable(telemetry.derived.R, telemetry.saved.R),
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
const servoPercent = computed({ get: () => Math.round(state.servoGain * 100), set: (percent: number) => { state.servoGain = percent / 100; } });
/** Why the pads are off, and the tag that says it on them. */
const padBlock = computed(() => waitingForCameras(telemetry) ?? (telemetry.field ? undefined : NO_FIELD));
const padTag = computed(() => telemetry.ready ? { state: "warning" as const, text: "no intrinsic" } : { state: "pending" as const, text: "cameras" });
const update = (role: "L" | "R" | "ALL") => session.call("updateDrift", { role });
</script>

<template>
  <TripleStage dock-key="calibrate-drift" class="stage ui-controls native-controls" :streams="streams" :points="points">
    <template #caption="{ role }"><FollowTag v-if="role !== 'C'" :status="statusOver(telemetry.motion_status, role)" @follow="session.call('follow', undefined)" /></template>
    <template #overlay="{ role }">
      <ResidualArrows v-if="role === 'C'" :residuals="telemetry.selfCalibration.residuals" />
    </template>
    <template #under="{ role }">
      <MarkerTargetInputs :session="session" :role="role" :detected="!!telemetry.detection[role]" />
      <template v-if="role !== 'C'">
        <Drift label="Derived" title="Measured now, from the markers" :drift="telemetry.derived[role]" />
        <Drift label="Change" title="Measured now against the saved drift" :drift="delta(telemetry.derived[role], telemetry.saved[role])" />
        <div class="pad">
          <MirrorPad :refused="refusalOf(telemetry.motion_status, role)" :short="null" :waiting="padBlock">
            <PosPad :pos="padBlock ? null : eyePos(role)" :lim="padLim" unit="°" :digits="2" :step="0.5"
              :color="THEME[role]" :aria-label="`${role === 'L' ? 'Left' : 'Right'} mirror angle`" @select="(p) => (override[role].value = radians(p))" />
            <span v-if="padBlock" class="why" :class="padTag.state" :title="padBlock"><StateGlyph :state="padTag.state" :title="padBlock" />{{ padTag.text }}</span>
          </MirrorPad>
        </div>
      </template>
      <template v-else>
        <h3 class="way text-subheading" title="From the markers in the three pictures"><UiIcon name="grid" :size="12" />Markers<span v-if="halted" class="halted" :title="OUTPUT_OFF"><StateGlyph state="fault" :size="12" :title="OUTPUT_OFF" />halted</span><PendingWrites class="pending" :count="pendingWrites" /></h3>
        <div class="action-row">
          <UiButton :disabled="!updatable.L" :title="block('L') ?? 'Save the left drift'" @click="update('L')">Save L</UiButton>
          <UiButton :disabled="!updatable.L || !updatable.R" :title="block('ALL') ?? 'Save both drifts'" @click="update('ALL')">Save both</UiButton>
          <UiButton :disabled="!updatable.R" :title="block('R') ?? 'Save the right drift'" @click="update('R')">Save R</UiButton>
        </div>
        <Drift label="Saved L" :drift="telemetry.saved.L" />
        <Drift label="Saved R" :drift="telemetry.saved.R" />
        <SelfCalibrateStrip :session="session" />
        <MarkerSliders>
          <RangeSlider v-model="servoPercent" label="Servo gain" unit="%" :digits="0" editable
            :min="5" :max="100" :neutral="50" :step="5"
            title="Fraction of the angular marker offset removed per detection" />
        </MarkerSliders>
      </template>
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
.stage { --under: calc(var(--h-control) + 2 * var(--h-row) + var(--sp-2)); }
.pad { align-self: center; inline-size: max(var(--w-picture-min), var(--pad)); }
.why { display: flex; align-items: center; gap: var(--sp-4); color: var(--text-muted); position: absolute; inset: var(--sp-12) var(--sp-12) auto auto; margin: var(--sp-12); font: var(--fs-label)/var(--h-table-row) var(--font-mono); }
.why.warning { color: var(--warn); }
.way { display: flex; align-items: center; gap: var(--sp-4); block-size: var(--h-row); padding-block-start: var(--sp-2); border-block-start: 1px solid var(--border); }
.halted { display: flex; align-items: center; gap: var(--sp-4); margin-inline-start: var(--sp-4); color: var(--danger-text); font: var(--fs-label)/1 var(--font-mono); }
.pending { margin-inline-start: auto; }
</style>
