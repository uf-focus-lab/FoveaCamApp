<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { Point2d } from "core/Geometry";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import ScanDial from "@modules/mirror-link/ScanDial.vue";
import VisitSlider from "./VisitSlider.vue";
import { scheduledProfile, ringMargin, type MirrorKinetics } from "./planner/schedule";
import { sweepUs, SCAN_HZ_RANGE } from "@modules/mirror-link/scan";
import { DEFAULT_MULTI_FOVEA_SCAN_HZ, MAX_MULTI_FOVEA_SCAN_HZ } from "./contract";
import { demoTargets } from "./planner/simulation";
import { minimumTrackAgeMs } from "./planner/rig";
import { DEFAULT_ROLLING_SCAN, ROLLING_LIMITS as limits, type RollingScanDefaults } from "./planner/defaults";
import { amplitudeAtHigherRate, autoScanAmplitude, autoTargetAmplitude } from "./auto-selector";
import { aimRange } from "./rolling-view";
import type { ScanAmplitudeRange } from "./planner/scan-limit";
import type { RollingField } from "./planner/field";
import type { TargetDefinition } from "./planner/targets";

const target = defineModel<TargetDefinition>({ required: true });
const props = defineProps<{
  baseHz?: number; amplitudeRange?: ScanAmplitudeRange; triggerDelayUs?: number; responseDelayUs?: number; kinetics?: MirrorKinetics;
  rolling?: boolean; field?: RollingField | null; canTrack?: boolean; scanDefaults?: RollingScanDefaults | null;
  scanAim?: Point2d;
}>();
const aimBounds = computed(() => {
  const { eyes, location } = target.value;
  if (!props.field || location.kind !== "fixed") return;
  return {
    x: aimRange(props.field, target.value.autoEye && eyes !== "stereo" ? "either" : eyes, location.angle, "x"),
    y: aimRange(props.field, target.value.autoEye && eyes !== "stereo" ? "either" : eyes, location.angle, "y"),
  };
});
const emit = defineEmits<{ motion: [mode: "track" | "fixed"] }>();
const eyes = [{ label: "L", value: "L" }, { label: "Stereo", value: "stereo" }, { label: "R", value: "R" }] as const;
const modes = computed(() => [
  { label: "Fixed", value: "fixed" },
  { label: "Track", value: "track", disabled: props.rolling && !props.canTrack },
] as const);
const programs = [
  { label: "Object", value: "object" }, { label: "1D ring", value: "ring" }, { label: "2D strip", value: "strip" },
] as const;
const profile = computed(() => target.value.program.kind === "object" ? null : target.value.program.profile);
const minAgeMs = computed(() => {
  if (!props.rolling) return 1;
  try { return minimumTrackAgeMs(target.value.program, props, target.value.eyes); }
  catch { return 1; } // An incomplete exposure window can be invalid while editing.
});

function changeProgram(kind: TargetDefinition["program"]["kind"] | null) {
  if (!kind || kind === target.value.program.kind) return;
  const templates = demoTargets();
  const source = templates.find(t => t.program.kind === kind)!;
  if (templates.some(t => t.label === target.value.label)) target.value.label = source.label;
  target.value.program = source.program;
}

const scan = computed(() => target.value.program.kind === "object" ? null : target.value.program);
const scanDefault = computed(() => scan.value && props.scanDefaults?.[target.value.eyes][scan.value.kind]);
const defaultHz = computed(() => target.value.autoSelected && props.baseHz != null ? props.baseHz :
  scanDefault.value?.scan_hz ?? DEFAULT_MULTI_FOVEA_SCAN_HZ);
const automaticAmplitude = computed(() => target.value.autoSelected && profile.value
  ? autoTargetAmplitude(scanDefault.value ?? DEFAULT_ROLLING_SCAN, profile.value.scan_hz, target.value.eyes,
    props.field, props.scanAim) : undefined);

function setFrequency(hz: number) {
  const p = profile.value;
  if (!p) return;
  const calibrated = scanDefault.value;
  if (props.rolling && !target.value.autoSelected && calibrated &&
      p.scan_amp === autoScanAmplitude(calibrated, p.scan_hz)) {
    p.scan_amp = autoScanAmplitude(calibrated, hz);
  } else if (props.rolling && hz > p.scan_hz && (!target.value.autoSelected || target.value.amplitudeOverride)) {
    p.scan_amp = amplitudeAtHigherRate(p, hz, props.amplitudeRange?.limit, calibrated ?? DEFAULT_ROLLING_SCAN);
  }
  if (target.value.autoSelected) target.value.frequencyOverride = hz !== defaultHz.value;
  p.scan_hz = hz;
}

function setAmplitude(amplitude: number) {
  if (!profile.value || profile.value.scan_amp === amplitude) return;
  if (target.value.autoSelected) target.value.amplitudeOverride = amplitude !== automaticAmplitude.value;
  profile.value.scan_amp = amplitude;
}
const fiveFov = computed(() => props.amplitudeRange?.fiveFov);
function setFiveFov() {
  const next = fiveFov.value;
  if (!next || !profile.value) return;
  if (target.value.autoSelected) {
    target.value.frequencyOverride = next.scan_hz !== defaultHz.value;
    target.value.amplitudeOverride = true;
  }
  Object.assign(profile.value, next);
}

const effective = computed(() => scan.value && scheduledProfile(scan.value));
const amplitudeMax = computed(() => props.amplitudeRange?.limit ?? limits.maxAmplitude);
const amplitudeHint = computed(() => props.amplitudeRange?.limit == null ? "Half of the full scan sweep" :
  `Half of the full scan sweep · Estimated limit at this aim and rate ${amplitudeMax.value.toFixed(2)}°`);
const estimatedRingLead = computed(() => scan.value?.kind === "ring" && scan.value.autoTiming && !!props.kinetics);
const period = computed(() => profile.value ? sweepUs(profile.value.scan_hz) : 0);
function setRingMargin(value: number) {
  const s = scan.value;
  if (s?.kind !== "ring") return;
  s.autoTiming = false;
  s.ringMarginUs = value;
}

function setAxis(angle: number) {
  if (!scan.value) return;
  scan.value.autoAxis = false;
  scan.value.profile.scan_axis_deg = angle;
}

function setWindow(i: number, percent: number) {
  profile.value!.scan_window[i] = percent / 100;
}
</script>

<template>
  <div class="settings" :class="{ live: rolling }">
    <div v-if="!rolling" class="row">Fovea
      <UiSegmented :options="eyes" label="Fovea" :model-value="target.eyes"
        @update:model-value="$event && (target.eyes = $event)" />
    </div>
    <div v-if="!rolling" class="row">Motion
      <UiSegmented :options="modes" label="Motion" :model-value="target.location.kind"
        @update:model-value="$event && emit('motion', $event)" />
    </div>
    <div v-if="rolling && !target.autoSelected && aimBounds && target.location.kind === 'fixed'" class="row">Aim · mrad
      <div class="pair">
        <UiNumberField v-for="axis in (['x', 'y'] as const)" :key="axis"
          :label="'Aim ' + axis" :model-value="target.location.angle[axis] * 1000"
          v-bind="aimBounds[axis]" :digits="1" :step="0.1" :unit="axis.toUpperCase()"
          @update:model-value="target.location.angle[axis] = $event / 1000" />
      </div>
    </div>
    <div v-if="!rolling" class="row">Distance
      <div class="pair">
        <UiToggle label="Infinite distance" title="Infinite distance" :model-value="target.distanceMm === null"
          @update:model-value="target.distanceMm = $event ? null : 5000" />
        <span class="infinity">∞</span>
        <UiNumberField v-if="target.distanceMm !== null" v-model="target.distanceMm" label="Distance"
          :min="1" :max="1000000" :digits="0" :step="100" unit="mm" />
      </div>
    </div>
    <template v-if="!target.autoSelected && target.location.kind === 'track'">
      <slot name="tracking" />
      <div class="row">Offset · mrad
        <div class="pair">
          <UiNumberField v-for="axis in (['x', 'y'] as const)" :key="axis"
            :label="'Aim offset ' + axis" :model-value="target.location.aimOffset[axis] * 1000"
            :min="rolling ? -limits.maxOffsetMrad : -50" :max="rolling ? limits.maxOffsetMrad : 50"
            :digits="1" :step="rolling ? 0.1 : 0.5" :unit="axis.toUpperCase()"
            @update:model-value="target.location.aimOffset[axis] = $event / 1000" />
        </div>
      </div>
      <div class="row">{{ rolling ? "Age / speed" : "Max age" }}
        <div class="pair">
          <UiNumberField label="Maximum track age" :model-value="target.location.maxAgeUs / 1000"
            :min="minAgeMs" :max="limits.maxAgeUs / 1000"
            :title="rolling ? 'Minimum for this visit · ' + minAgeMs + ' ms' : undefined" :digits="0" :step="5" unit="ms"
            @update:model-value="target.location.maxAgeUs = $event * 1000" />
          <UiNumberField v-if="rolling" v-model="target.location.maxSpeedRadS" label="Maximum angular speed"
            :min="0.01" :max="limits.maxSpeedRadS" :digits="2" :step="0.01" unit="rad/s" />
        </div>
      </div>
    </template>
    <UiSegmented v-if="!rolling" class="program" :options="programs" label="Content" :model-value="target.program.kind"
      @update:model-value="changeProgram" />
    <VisitSlider v-if="!rolling && target.program.kind === 'object'" v-model="target.program.exposureUs" label="Exposure"
      :min="10" :max="100000" :digits="0"
      :step="100" :neutral="2000" unit="µs" />
    <template v-else-if="scan && profile && effective">
      <div class="metrics">
        <div class="frequency">
          <VisitSlider :model-value="profile.scan_hz" @update:model-value="setFrequency"
            label="Code rate" :caption="target.autoSelected ? 'Rate' : undefined" :min="rolling ? limits.minHz : SCAN_HZ_RANGE.min"
            :max="MAX_MULTI_FOVEA_SCAN_HZ" :digits="2" :step="0.1" :neutral="defaultHz" unit="Hz" />
          <UiButton v-if="target.autoSelected" variant="quiet" icon="reset" :disabled="!target.frequencyOverride"
            aria-label="Use base code rate" :title="'Use base code rate · ' + defaultHz.toFixed(2) + ' Hz'"
            @click="setFrequency(defaultHz)" />
        </div>
        <VisitSlider :model-value="profile.scan_amp" @update:model-value="setAmplitude"
          label="Amplitude" :min="0.01" :max="Math.max(0.01, amplitudeMax)"
          :title="amplitudeHint" :disabled="amplitudeMax < 0.01"
          :caption="profile.scan_amp > amplitudeMax ? '≤ ' + amplitudeMax.toFixed(2) + '°' : 'Amplitude'"
          :digits="2" :step="rolling ? 0.01 : 0.1"
          :neutral="rolling ? Math.min(amplitudeMax, automaticAmplitude ?? scanDefault?.scan_amp ?? 0.1) : 0.5" unit="°" />
        <VisitSlider v-if="profile.scan_mode === 'ellipse' && !target.autoSelected" v-model="profile.scan_ratio" label="Axis ratio"
          :min="0.01" :max="1" :digits="2" :step="0.05" :neutral="1" />
        <VisitSlider v-if="scan.kind === 'ring' && !target.autoSelected" :model-value="ringMargin(scan, triggerDelayUs, kinetics)"
          :label="estimatedRingLead ? 'Ring lead' : 'Ring margin'" :caption="estimatedRingLead ? 'Lead' : 'Margin'"
          :min="1" :max="period" :digits="0" :step="100" unit="µs"
          :title="estimatedRingLead ? 'Estimated lead before the delayed exposure. Braking starts at shutter close.'
            : 'Additional circular motion before and after the exposed turn'"
          @update:model-value="setRingMargin" />
      </div>
      <div class="row dials">
        <UiButton v-if="rolling" variant="quiet" :disabled="!fiveFov"
          :title="fiveFov ? 'Set full sweep to five vertical fields of view (±' + fiveFov.scan_amp.toFixed(2) + '°)' : 'No calibrated 5× sweep available'"
          @click="setFiveFov">
          5× VFoV<span v-if="fiveFov && fiveFov.scan_hz !== profile.scan_hz"> · {{ fiveFov.scan_hz }} Hz</span>
        </UiButton>
        <template v-if="target.autoSelected">
          <ScanDial v-model="profile.scan_phase" :phase-label="scan.kind === 'ring' ? 'Orbit phase' : undefined" />
          <span v-if="scan.kind === 'strip'" class="axis">Auto axis · {{ profile.scan_axis_deg.toFixed(1) }}°</span>
        </template>
        <template v-else>
          <ScanDial :model-value="profile.scan_axis_deg" :mode="profile.scan_mode" :inverted="profile.scan_invert"
            @update:model-value="setAxis" />
          <label v-if="scan.kind === 'strip'">Auto axis <UiToggle label="Auto orientation" :model-value="!!scan.autoAxis"
            title="Scan perpendicular to the bright strip. Turn the dial to override." @update:model-value="scan.autoAxis = $event" /></label>
          <ScanDial v-model="profile.scan_phase" :phase-label="scan.kind === 'ring' ? 'Orbit phase' : undefined" />
          <label v-if="scan.kind === 'ring'" title="Choose the lead and starting angle for a smooth entry. Turn off to set orbit phase and margin manually.">
            Auto timing <UiToggle label="Automatic ring timing" :model-value="!!scan.autoTiming"
              @update:model-value="scan.autoTiming = $event" />
          </label>
        </template>
      </div>
      <div v-if="scan.kind === 'strip'" class="metrics">
        <VisitSlider v-for="i in [0, 1]" :key="i" :model-value="effective.scan_window[i] * 100"
          :caption="i ? 'End' : 'Start'" :label="i ? 'Window end' : 'Window start'"
          :min="i ? effective.scan_window[0] * 100 + 0.1 : 0" :max="i ? 100 : effective.scan_window[1] * 100 - 0.1"
          :digits="1" :step="1" unit="%" @update:model-value="setWindow(i, $event)" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.settings { display: grid; gap: 8px; }
.live { gap: 6px; }
.metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 8px; }
.frequency { display: flex; gap: 4px; align-items: center; }
.frequency .metric { flex: 1; }
.axis { color: var(--text-muted); }
label { display: flex; align-items: center; gap: 5px; justify-content: space-between; white-space: nowrap; }
.dials { flex-wrap: wrap; }
.row, .pair { display: flex; align-items: center; gap: 6px; min-width: 0; }
.row { justify-content: space-between; }
.row > .number { width: 106px; }
.pair .number { max-width: 106px; flex: 1; }
.row > .pair:last-child { width: 68%; justify-content: flex-end; }
.infinity { font-size: 18px; color: var(--text-muted); }
.settings .program { width: 100%; margin: 5px 0; }
.program :deep(button) { flex: 1; }
.dials { justify-content: space-between; }
</style>
