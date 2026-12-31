<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import ResidualReadout from "@modules/mirror-link/ResidualReadout.vue";
import ScanDial from "@modules/mirror-link/ScanDial.vue";
import VisitSlider from "./VisitSlider.vue";
import { EXPOSURE_DIGITS, EXPOSURE_STEP_MS, msBounds, msOf, usOf } from "./exposure-ms";
import { normalizeScanPhase, SCAN_HZ_RANGE, SCAN_PHASE_RANGE } from "@modules/mirror-link/scan";
import { DEFAULT_SCAN_PROFILE } from "@modules/mirror-link/contract";
import { DEFAULT_MULTI_FOVEA_SCAN_HZ, MAX_MULTI_FOVEA_SCAN_HZ, type TourHop } from "./contract";
import { changeProgram, defaultScanAmp, maxScanAmp, ROLLING_LIMITS as limits } from "./planner/defaults";
import { scheduledProfile } from "./planner/scan";
import { aimRange } from "./rolling-view";
import { targetFaultTitle } from "./fault-title";
import type { RefusalKey, TargetRefusal } from "./planner/refusal";
import type { RollingField } from "./planner/field";
import type { TargetDefinition } from "./planner/targets";

const target = defineModel<TargetDefinition>({ required: true });
const props = defineProps<{
  baseHz?: number; rolling?: boolean; field?: RollingField | null; canTrack?: boolean; refusal?: TargetRefusal | null; hop?: TourHop;
  /** How old the track is now. */ ageMs?: number | null;
  /** The tour does not fly this target's newest edit yet. */ settling?: boolean;
}>();
const refusedFor = (key: RefusalKey) => props.refusal?.keys.includes(key) ? targetFaultTitle(props.refusal) : null;
function refused(key: RefusalKey) {
  const title = refusedFor(key);
  return title ? { class: "ui-refused", title, "aria-invalid": true } : {};
}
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

function selectProgram(kind: TargetDefinition["program"]["kind"] | null) {
  if (!kind || kind === target.value.program.kind) return;
  changeProgram(target.value, kind, props.field);
}

const scan = computed(() => target.value.program.kind === "object" ? null : target.value.program);
const defaultHz = computed(() => target.value.autoSelected && props.baseHz != null ? props.baseHz : DEFAULT_MULTI_FOVEA_SCAN_HZ);
const defaultAmp = computed(() => defaultScanAmp(props.field));
const maxAmp = computed(() => maxScanAmp(props.field));
const amplitudeTitle = computed(() => [`± from centre · full sweep ${(2 * (profile.value?.scan_amp ?? 0)).toFixed(2)}°`,
  props.field?.foveaFov && "default 80 % of fovea height"].filter(Boolean).join(" · "));

function setFrequency(hz: number) {
  const p = profile.value;
  if (!p) return;
  if (target.value.autoSelected) target.value.frequencyOverride = hz !== defaultHz.value;
  p.scan_hz = hz;
}

function setExposure(us: number) {
  if (target.value.program.kind === "object") target.value.program.exposureUs = us;
}

function setAmplitude(amplitude: number) {
  if (!profile.value || profile.value.scan_amp === amplitude) return;
  if (target.value.autoSelected) target.value.amplitudeOverride = amplitude !== defaultAmp.value;
  profile.value.scan_amp = amplitude;
}

const effective = computed(() => scan.value && scheduledProfile(scan.value));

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
  <div class="settings">
    <div v-if="!rolling" class="row">Fovea
      <UiSegmented :options="eyes" label="Fovea" :model-value="target.eyes"
        @update:model-value="$event && (target.eyes = $event)" />
    </div>
    <div v-if="!rolling" class="row">Motion
      <UiSegmented :options="modes" label="Motion" :model-value="target.location.kind"
        @update:model-value="$event && emit('motion', $event)" />
    </div>
    <div v-if="rolling && !target.autoSelected && aimBounds && target.location.kind === 'fixed'" class="row">Aim · mrad
      <div class="pair" v-bind="refused('aim')">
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
        <div class="pair" v-bind="refused('aimOffset')">
          <UiNumberField v-for="axis in (['x', 'y'] as const)" :key="axis"
            :label="'Aim offset ' + axis" :model-value="target.location.aimOffset[axis] * 1000"
            :min="rolling ? -limits.maxOffsetMrad : -50" :max="rolling ? limits.maxOffsetMrad : 50"
            :digits="1" :step="rolling ? 0.1 : 0.5" :unit="axis.toUpperCase()"
            @update:model-value="target.location.aimOffset[axis] = $event / 1000" />
        </div>
      </div>
      <div class="row"><span v-if="rolling" title="Track age now, ms · its limits beside it">Age <b>{{ ageMs == null ? "—" : Math.round(ageMs) }}</b> / speed</span><template v-else>Max age</template>
        <div class="pair">
          <UiNumberField label="Maximum track age" :model-value="target.location.maxAgeUs / 1000"
            :min="1" :max="limits.maxAgeUs / 1000" :digits="0" :step="5" unit="ms"
            @update:model-value="target.location.maxAgeUs = $event * 1000" />
          <UiNumberField v-if="rolling" v-model="target.location.maxSpeedRadS" label="Maximum angular speed"
            :min="0.01" :max="limits.maxSpeedRadS" :digits="2" :step="0.01" unit="rad/s" />
        </div>
      </div>
    </template>
    <UiSegmented v-if="!rolling" wide class="program" :options="programs" label="Content" :model-value="target.program.kind"
      @update:model-value="selectProgram" />
    <ResidualReadout v-if="rolling" class="flown" spread :residual="hop?.residual" :settling="settling" :amplitude="target.program.kind !== 'object'" />
    <VisitSlider v-if="!rolling && target.program.kind === 'object'" :model-value="msOf(target.program.exposureUs)" label="Exposure"
      v-bind="{ ...msBounds({ min: 10, max: 100_000 }), ...refused('exposureUs') }" :digits="EXPOSURE_DIGITS"
      :step="EXPOSURE_STEP_MS" :neutral="2" unit="ms" @update:model-value="setExposure(usOf($event))" />
    <template v-else-if="scan && profile && effective">
      <div class="sweep">
        <div class="stack">
          <div class="frequency">
            <VisitSlider :model-value="profile.scan_hz" @update:model-value="setFrequency"
              label="Code rate" :caption="target.autoSelected ? 'Rate' : undefined" :min="rolling ? limits.minHz : SCAN_HZ_RANGE.min"
              :max="MAX_MULTI_FOVEA_SCAN_HZ" :digits="2" :step="0.1" :neutral="defaultHz" unit="Hz" v-bind="refused('scan_hz')" />
            <UiButton v-if="target.autoSelected" variant="quiet" icon="reset" :disabled="!target.frequencyOverride"
              aria-label="Use base code rate" :title="'Use base code rate · ' + defaultHz.toFixed(2) + ' Hz'"
              @click="setFrequency(defaultHz)" />
          </div>
          <VisitSlider :model-value="profile.scan_amp" @update:model-value="setAmplitude"
            label="Amplitude" :min="0.01" :max="maxAmp" :title="amplitudeTitle"
            :digits="2" :step="rolling ? 0.01 : 0.1"
            :neutral="defaultAmp" unit="°" v-bind="refused('scan_amp')" />
        </div>
        <ScanDial v-if="!target.autoSelected" :model-value="profile.scan_axis_deg" :mode="profile.scan_mode" :inverted="profile.scan_invert"
          :refusal="refusedFor('scan_axis_deg')" @update:model-value="setAxis" />
        <span v-else-if="scan.kind === 'strip'" class="axis">Auto axis · {{ profile.scan_axis_deg.toFixed(1) }}°</span>
      </div>
      <div class="metrics">
        <VisitSlider :model-value="normalizeScanPhase(profile.scan_phase)" @update:model-value="profile.scan_phase = normalizeScanPhase($event)" caption="Phase" :label="scan.kind === 'ring' ? 'Orbit phase' : 'Schedule phase'" :title="scan.kind === 'ring' ? 'Orbit phase' : 'Schedule phase'"
          :min="SCAN_PHASE_RANGE.min" :max="SCAN_PHASE_RANGE.max - 0.001" :digits="3" :step="0.01" :neutral="DEFAULT_SCAN_PROFILE.scan_phase" unit="rad" v-bind="refused('scan_phase')" />
        <VisitSlider v-if="profile.scan_mode === 'ellipse' && !target.autoSelected" v-model="profile.scan_ratio" label="Axis ratio"
          :min="0.01" :max="1" :digits="2" :step="0.05" :neutral="1" v-bind="refused('scan_ratio')" />
        <label v-if="scan.kind === 'strip' && !target.autoSelected">Auto axis <UiToggle label="Auto orientation" :model-value="!!scan.autoAxis"
          title="Scan perpendicular to the bright strip. Turn the dial to override." @update:model-value="scan.autoAxis = $event" /></label>
        <template v-if="scan.kind === 'strip'">
          <VisitSlider v-for="i in [0, 1]" :key="i" :class="{ first: !i }" :model-value="effective.scan_window[i] * 100"
            :caption="i ? 'End' : 'Start'" :label="i ? 'Window end' : 'Window start'"
            :min="i ? effective.scan_window[0] * 100 + 0.1 : 0" :max="i ? 100 : effective.scan_window[1] * 100 - 0.1"
            :digits="1" :step="1" unit="%" v-bind="refused('scan_window')" @update:model-value="setWindow(i, $event)" />
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.settings { display: grid; gap: var(--sp-2); }
.metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sp-2) var(--sp-8); }
/* The dial stands beside two sliders of the same height. */
.sweep { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: var(--sp-8); }
.sweep .stack { display: grid; gap: var(--sp-2); }
.first { grid-column: 1; }
.frequency { display: flex; gap: var(--sp-4); align-items: center; }
.frequency .metric { flex: 1; }
.axis, label, .row, .flown { color: var(--text-muted); font-size: var(--fs-label); }
label { display: flex; align-items: center; gap: var(--sp-4); justify-content: space-between; white-space: nowrap; }
.row, .pair { display: flex; align-items: center; gap: var(--sp-6); min-width: 0; }
.row { justify-content: space-between; }
.row > .number { width: var(--w-select); }
.pair .number { max-width: var(--w-select); flex: 1; }
.row > .pair:last-child { width: 68%; justify-content: flex-end; }
b { display: inline-block; min-inline-size: 3ch; color: var(--text); font-weight: var(--fw-text); text-align: end; }
.infinity { font-size: var(--fs-title); color: var(--text-muted); }
.program { margin: var(--sp-2) 0; }
</style>
