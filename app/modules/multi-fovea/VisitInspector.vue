<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import ScanDial from "@modules/mirror-link/ScanDial.vue";
import VisitSlider from "./VisitSlider.vue";
import { SCAN_HZ_RANGE } from "@modules/mirror-link/scan";
import { DEFAULT_MULTI_FOVEA_SCAN_HZ, MAX_MULTI_FOVEA_SCAN_HZ, type TourHop } from "./contract";
import { changeProgram, defaultScanAmp, maxScanAmp, ROLLING_LIMITS as limits } from "./planner/defaults";
import { scheduledProfile } from "./planner/scan";
import { aimRange, mdeg } from "./rolling-view";
import { targetFaultTitle } from "./fault-title";
import type { RefusalKey, TargetRefusal } from "./planner/refusal";
import type { RollingField } from "./planner/field";
import type { TargetDefinition } from "./planner/targets";

const target = defineModel<TargetDefinition>({ required: true });
const props = defineProps<{
  baseHz?: number; rolling?: boolean; field?: RollingField | null; canTrack?: boolean; refusal?: TargetRefusal | null; hop?: TourHop;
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
      <div class="row">{{ rolling ? "Age / speed" : "Max age" }}
        <div class="pair">
          <UiNumberField label="Maximum track age" :model-value="target.location.maxAgeUs / 1000"
            :min="1" :max="limits.maxAgeUs / 1000" :digits="0" :step="5" unit="ms"
            @update:model-value="target.location.maxAgeUs = $event * 1000" />
          <UiNumberField v-if="rolling" v-model="target.location.maxSpeedRadS" label="Maximum angular speed"
            :min="0.01" :max="limits.maxSpeedRadS" :digits="2" :step="0.01" unit="rad/s" />
        </div>
      </div>
    </template>
    <UiSegmented v-if="!rolling" class="program" :options="programs" label="Content" :model-value="target.program.kind"
      @update:model-value="selectProgram" />
    <div v-if="rolling" class="row flown">
      <span title="Largest predicted path error in the last window, ringing included">Error <b>{{ hop?.residualRad == null ? "—" : mdeg(hop.residualRad) }}</b> mdeg</span>
      <span v-if="target.program.kind !== 'object'" :class="{ loose: hop && hop.reach < 1 }"
        title="Amplitude flown, of the amplitude asked">Amplitude <b>{{ hop ? (hop.reach * 100).toFixed(0) : "—" }}</b> %</span>
    </div>
    <VisitSlider v-if="!rolling && target.program.kind === 'object'" v-model="target.program.exposureUs" label="Exposure"
      :min="10" :max="100000" :digits="0"
      :step="100" :neutral="2000" unit="µs" v-bind="refused('exposureUs')" />
    <template v-else-if="scan && profile && effective">
      <div class="metrics">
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
        <VisitSlider v-if="profile.scan_mode === 'ellipse' && !target.autoSelected" v-model="profile.scan_ratio" label="Axis ratio"
          :min="0.01" :max="1" :digits="2" :step="0.05" :neutral="1" v-bind="refused('scan_ratio')" />
</div>
      <div class="row dials">
        <template v-if="target.autoSelected">
          <ScanDial v-model="profile.scan_phase" :phase-label="scan.kind === 'ring' ? 'Orbit phase' : undefined"
            :refusal="refusedFor('scan_phase')" />
          <span v-if="scan.kind === 'strip'" class="axis">Auto axis · {{ profile.scan_axis_deg.toFixed(1) }}°</span>
        </template>
        <template v-else>
          <ScanDial :model-value="profile.scan_axis_deg" :mode="profile.scan_mode" :inverted="profile.scan_invert"
            :refusal="refusedFor('scan_axis_deg')" @update:model-value="setAxis" />
          <label v-if="scan.kind === 'strip'">Auto axis <UiToggle label="Auto orientation" :model-value="!!scan.autoAxis"
            title="Scan perpendicular to the bright strip. Turn the dial to override." @update:model-value="scan.autoAxis = $event" /></label>
          <ScanDial v-model="profile.scan_phase" :phase-label="scan.kind === 'ring' ? 'Orbit phase' : undefined"
            :refusal="refusedFor('scan_phase')" />
        </template>
      </div>
      <div v-if="scan.kind === 'strip'" class="metrics">
        <VisitSlider v-for="i in [0, 1]" :key="i" :model-value="effective.scan_window[i] * 100"
          :caption="i ? 'End' : 'Start'" :label="i ? 'Window end' : 'Window start'"
          :min="i ? effective.scan_window[0] * 100 + 0.1 : 0" :max="i ? 100 : effective.scan_window[1] * 100 - 0.1"
          :digits="1" :step="1" unit="%" v-bind="refused('scan_window')" @update:model-value="setWindow(i, $event)" />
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
.flown { font-size: 12px; color: var(--text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.flown b { display: inline-block; min-width: 4ch; font-weight: inherit; text-align: end; color: var(--text); }
.flown .loose b { color: var(--warn); }
.infinity { font-size: 18px; color: var(--text-muted); }
.settings .program { width: 100%; margin: 5px 0; }
.program :deep(button) { flex: 1; }
.dials { justify-content: space-between; }
</style>
