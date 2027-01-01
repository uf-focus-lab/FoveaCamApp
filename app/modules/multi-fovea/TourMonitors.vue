<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import ProfileMark from "@src/components/ProfileMark.vue";
import { useControllerGrant } from "@src/components/controller-session";
import { ROLE } from "@lib/camera-config";
import { computed } from "vue";
import type { TargetTile } from "./frame-routing";
import type { Session } from "@lib/orchestrator/client";
import FrameView from "@src/components/FrameView.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiLinkToggle from "@src/ui/UiLinkToggle.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import CameraFault from "@src/components/CameraFault.vue";
import VisitSlider from "./VisitSlider.vue";
import TourScope from "./TourScope.vue";
import { targetFaultTitle, tourFaultTitle } from "./fault-title";
import type { TargetRefusal } from "./planner/refusal";
import FaultTag from "./FaultTag.vue";
import { ROLLING_LIMITS } from "./planner/defaults";
import { scanWindowUs, scheduledProfile } from "./planner/scan";
import type { TargetDefinition } from "./planner/targets";
import type { MultiFoveaContract } from "./contract";
import type { GalleryTarget } from "./gallery";
import { mirrors } from "./mirror-paths";
import { tourRates } from "./tour-rates";
import { steadyFields } from "@src/composables/steady";
import { useFreshExposures } from "./fresh-exposures";
import { EXPOSURE_DIGITS, EXPOSURE_STEP_MS, msBounds, msOf, usOf } from "./exposure-ms";
import { assignment, isAutoMono, toggleEye, transferEye } from "./target-assignment";

const props = defineProps<{
  session: Session<MultiFoveaContract>;
  target?: GalleryTarget;
  definition?: TargetDefinition;
  /** Every target, for the windows of the tour. */
  targets?: readonly GalleryTarget[];
  /** Why this target, as last edited, does not fly. */
  fault?: TargetRefusal;
  foveas: readonly { eye: "L" | "R"; tile: TargetTile | null }[];
}>();
type Eye = "L" | "R";
type Camera = NonNullable<TargetDefinition["camera"]>;
const otherEye = (eye: Eye): Eye => eye === "L" ? "R" : "L";
const lastEye = new WeakMap<TargetDefinition, Eye>();
const program = computed(() => props.definition?.program);
const linked = computed(() => {
  const p = program.value;
  if (p?.kind === "object" && p.rightExposureUs !== undefined && p.rightExposureUs !== p.exposureUs) return false;
  return props.definition?.camera?.linked ?? true;
});
const scanPulse = computed(() => {
  const scan = program.value;
  if (!scan || scan.kind === "object") return 0;
  try { return scanWindowUs(scheduledProfile(scan)).pulseUs; }
  catch { return 0; }
});
const rolling = steadyFields(() => props.session.telemetry.rolling);
const fresh = useFreshExposures(() => rolling.exposures);
const rates = computed(() => {
  if (!props.definition || rolling.phase !== "running") return null;
  const own = tourRates(rolling.exposures, props.definition.id);
  return fresh.value ? own : { ...own, hz: null, maxGapMs: null };
});
const health = computed(() => rolling.motion);
const grant = useControllerGrant();
const gains = computed(() => props.session.telemetry.foveaGains);
const feeds = computed(() => mirrors.map(({ eye, color }) => {
  const target = props.definition ?? props.target;
  const enabled = !!target?.enabled && (target.eyes === "stereo" || target.eyes === eye);
  const unused = !!target && !enabled;
  const tile = unused ? null : props.foveas.find(f => f.eye === eye)?.tile ?? null;
  return { eye, color, enabled, unused, tile };
}));

const autoMono = computed(() => !!props.definition && isAutoMono(props.definition));
const manualMono = computed(() => !!props.definition && assignment(props.definition) === "mono" && !autoMono.value);

function cameraSetting(eye: Eye): Camera[Eye] {
  const setting = props.definition?.camera?.[eye];
  const range = gains.value?.[eye];
  return setting ?? { gainDb: range?.value ?? 0 };
}

function gainBounds(eye: Eye) {
  const range = gains.value?.[eye];
  if (!range) return { min: cameraSetting(eye).gainDb, max: cameraSetting(eye).gainDb };
  const peer = gains.value?.[otherEye(eye)];
  if (!linked.value || !peer) return range;
  return { min: Math.max(range.min, peer.min), max: Math.min(range.max, peer.max) };
}

function copyCamera(camera: Camera, source: Eye) {
  const peer = otherEye(source);
  const sourceRange = gains.value?.[source];
  const peerRange = gains.value?.[peer];
  const min = Math.max(sourceRange?.min ?? -Infinity, peerRange?.min ?? -Infinity);
  const max = Math.min(sourceRange?.max ?? Infinity, peerRange?.max ?? Infinity);
  if (min <= max) camera[source].gainDb = Math.min(max, Math.max(min, camera[source].gainDb));
  camera[peer] = { ...camera[source] };
}

function setGain(eye: Eye, edit: Partial<Camera[Eye]>) {
  const target = props.definition;
  if (!target) return;
  const camera = target.camera ?? { linked: linked.value, L: cameraSetting("L"), R: cameraSetting("R") };
  Object.assign(camera[eye], edit);
  if (camera.linked) copyCamera(camera, eye);
  target.camera = camera;
  lastEye.set(target, eye);
}

function exposure(eye: Eye) {
  const object = program.value;
  if (object?.kind !== "object") return scanPulse.value;
  return eye === "R" ? object.rightExposureUs ?? object.exposureUs : object.exposureUs;
}

function setExposure(eye: Eye, value: number) {
  const target = props.definition;
  if (!target || target.program.kind !== "object") return;
  lastEye.set(target, eye);
  if (linked.value) {
    target.program.exposureUs = value;
    delete target.program.rightExposureUs;
  } else if (eye === "R") target.program.rightExposureUs = value;
  else {
    target.program.rightExposureUs ??= target.program.exposureUs;
    target.program.exposureUs = value;
  }
}

function toggleLink() {
  const target = props.definition;
  if (!target) return;
  const source = lastEye.get(target) ?? (target.eyes === "R" ? "R" : "L");
  const camera = target.camera ?? { linked: linked.value, L: cameraSetting("L"), R: cameraSetting("R") };
  const sourceExposure = exposure(source);
  camera.linked = !linked.value;
  if (camera.linked) copyCamera(camera, source);
  target.camera = camera;
  if (camera.linked && target.program.kind === "object") {
    target.program.exposureUs = sourceExposure;
    delete target.program.rightExposureUs;
  }
}

</script>

<template>
  <section class="monitor" aria-label="Fovea camera views">
    <div class="feeds">
      <div v-for="{ eye, enabled, unused, tile } in feeds" :key="eye" :data-eye="eye">
        <div class="feed" :data-eye="eye">
          <FrameView :feed="tile?.feed" :stages="tile?.stages" :fullscreen="false" :info="false">
            <template #suffix><CameraFault :role="eye" :faults="session.telemetry.streamFaults" /></template>
            <template #empty>
              <div v-if="unused" class="unused">Fovea unused</div>
            </template>
          </FrameView>
          <div class="feed-label">
            <UiCameraMark :role="eye" />
            <UiToggle v-if="definition" :model-value="enabled"
              :label="ROLE[eye] + ' enabled'"
              class="ui-small" :disabled="autoMono" @update:model-value="toggleEye(definition, eye)" />
          </div>
          <UiButton v-if="definition && manualMono && unused" class="transfer"
            :aria-label="'Transfer target to ' + ROLE[eye]"
            :title="'Transfer target from ' + otherEye(eye) + ' to ' + eye"
            @click="transferEye(definition, eye)">
            <svg class="transfer-icon" :class="{ 'points-left': eye === 'L' }" width="14" height="14"
              viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65"
              stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
              <path d="M3 10h14m-5-5 5 5-5 5" />
            </svg>
          </UiButton>
          <b v-if="tile && target" :style="{ color: target.color }">#{{ target.number }}</b>
        </div>
        <div class="settings">
          <VisitSlider caption="Exposure" :empty="!definition" :label="eye + ' exposure'" :disabled="!enabled || program?.kind !== 'object'"
            :title="program?.kind !== 'object' ? 'Set by the scan window' : linked ? 'Both eyes share one exposure' : eye + ' exposure'"
            :model-value="msOf(exposure(eye))" v-bind="msBounds({ min: program?.kind === 'object' ? ROLLING_LIMITS.minExposureUs : 0, max: Math.max(ROLLING_LIMITS.maxExposureUs, scanPulse) })"
            :digits="EXPOSURE_DIGITS" :step="EXPOSURE_STEP_MS" unit="ms" @update:model-value="setExposure(eye, usOf($event))" />
          <div class="gain">
            <VisitSlider caption="Gain" :empty="!definition" :label="eye + ' gain'"
              title="Every target uses the lowest active physical gain for this eye. The remaining gain is applied to the preview."
              :disabled="!enabled || !gains || cameraSetting(eye).autoGain || gainBounds(eye).min >= gainBounds(eye).max"
              :model-value="cameraSetting(eye).gainDb" :min="gainBounds(eye).min"
              :max="Math.max(gainBounds(eye).min + 0.1, gainBounds(eye).max)"
              :digits="1" :step="0.5" unit="dB" @update:model-value="setGain(eye, { gainDb: $event })" />
            <UiButton :pressed="!!cameraSetting(eye).autoGain" :disabled="!definition || !enabled || !gains || gainBounds(eye).min >= gainBounds(eye).max"
              :aria-label="eye + ' auto gain'" title="Digital gain from this eye’s recent preview · the camera’s own gain stays at its minimum"
              @click="setGain(eye, { autoGain: !cameraSetting(eye).autoGain })">
              Auto
            </UiButton>
          </div>
        </div>
      </div>
    </div>
    <div class="link">
      <UiLinkToggle :model-value="linked" name="Link fovea camera settings" :disabled="!definition?.enabled"
        :title="!definition ? 'No target selected' : !definition.enabled ? 'Target disabled' : linked ? 'Unlink fovea camera settings' : 'Link fovea camera settings using the last edited eye'" @update:model-value="toggleLink" />
    </div>
  </section>
  <TourScope :session="session" :focus="target" :targets="targets">
    <section class="rates" aria-label="Tour timing">
      <span title="Exposures per second of this target">
        <b>{{ rates?.hz == null ? "—" : rates.hz.toFixed(1) }}</b> Hz</span>
      <FaultTag v-if="fault" :fault="fault" />
      <span v-else title="Longest interval between two exposures of this target">
        <b>{{ rates?.maxGapMs == null ? "—" : rates.maxGapMs.toFixed(0) }}</b> ms gap</span>
      <span :class="{ warn: rates?.failed }" :title="'Exposures that failed · ' + (rates?.failed ?? 0)">
        <b>{{ rates?.failed ?? 0 }}</b> failed</span>
      <span :class="{ warn: rates?.skipped }" :title="'Skipped past the code-boundary deadline · ' + (rates?.skipped ?? 0)">
        <b>{{ rates?.skipped ?? 0 }}</b> skipped</span>
      <span v-if="health" :class="{ warn: health.underruns || health.restarts }"
        :title="['Lanes ' + health.lanes.join(' / '), 'Planning lead ' + (health.leadUs / 1000).toFixed(1) + ' ms',
          'Planning max ' + (health.planningMaxUs / 1000).toFixed(1) + ' ms', 'Ran dry of planned path ' + health.underruns,
          'Late retries ' + health.lateRetries, 'Replans ' + health.replans, 'Restarts ' + health.restarts,
          ...Object.entries(health.faults ?? {}).map(([name, n]) => tourFaultTitle(name) + ' · ' + n)].join('\n')">
        <b>{{ health.underruns }}</b> dry <ProfileMark :grant="grant" /></span>
    </section>
  </TourScope>
</template>

<style scoped>
.monitor { position: relative; padding-bottom: var(--sp-4); }
.feeds { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sp-8); }
.feed { position: relative; aspect-ratio: 4 / 3; background: var(--bg-canvas); overflow: hidden; border-radius: var(--radius); }
.feed :deep(.container) { position: absolute; inset: 0; z-index: 0; margin: 0 !important; }
.unused { position: absolute; inset: 0; display: grid; place-items: center;
  color: var(--text-muted); font: var(--fs-body) var(--font-mono); }
.feed-label, .feed > b { position: absolute; top: var(--sp-4); z-index: 1; background: #090b0ec9; padding: 0 var(--sp-4);
  font: var(--fw-strong) var(--fs-label) var(--font-mono); border-radius: var(--radius); }
.feed-label { left: var(--sp-4); display: flex; align-items: center; gap: var(--sp-6); }
.feed > b, .transfer { right: var(--sp-4); }
.transfer { position: absolute; top: var(--sp-4); z-index: 1; padding-inline: var(--sp-4); }
.transfer-icon.points-left { transform: scaleX(-1); }
.settings { display: grid; gap: var(--sp-2); margin-top: var(--sp-4); }
.gain { display: flex; gap: var(--sp-4); }
.gain > .metric { flex: 1; }
.gain > button { flex: none; padding-inline: var(--sp-6); }
/* In the line between the two columns, at the middle of the rows it links: they keep to that line. */
.settings { box-sizing: border-box; inline-size: 100%; max-inline-size: calc(var(--w-slider) + var(--sp-8)); }
[data-eye="L"] .settings { margin-inline-start: auto; padding-inline-end: var(--sp-8); }
[data-eye="R"] .settings { padding-inline-start: var(--sp-8); }
.link { position: absolute; inset: auto 0 var(--sp-4); display: grid; place-items: center; block-size: calc(2 * var(--h-control) + var(--sp-2)); pointer-events: none; }
.link > * { pointer-events: auto; }
/* Beside the pads, a line each. */
.rates { display: flex; flex-direction: column; gap: var(--sp-2); min-width: 0; line-height: var(--h-row); font-variant-numeric: tabular-nums; white-space: nowrap;
  color: var(--text-muted); font: var(--fs-label)/var(--h-row) var(--font-mono); }
.rates > span { overflow: hidden; }
.rates b { display: inline-block; min-inline-size: 4ch; text-align: end; color: var(--text); font-size: var(--fs-body); font-weight: var(--fw-text); }
.rates .warn, .rates .warn b { color: var(--warn); }
</style>
