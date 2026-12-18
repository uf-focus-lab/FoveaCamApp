<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from 'vue';
import UiButton from '@src/ui/UiButton.vue';
import UiToggle from '@src/ui/UiToggle.vue';
import RangeSlider from '@src/ui/RangeSlider.vue';
import { DEFAULT_SCAN_PROFILE, type ScanProfile, type ScanScopeTelemetry } from './contract';
import { SCAN_AMP_RANGE, SCAN_HZ_DIGITS, SCAN_EXPOSURE_DELAY_US_RANGE, normalizeExposureDelayUs, sweepUs } from './scan';
import { reverseScanPatch, scanFrequency, scanFrequencyPatch, scanFrequencyRange } from './scan-controls';
import ScanDial from './ScanDial.vue';
import ScanScope from './ScanScope.vue';
import ZigzagControls from './ZigzagControls.vue';
import type { ScopePatch } from './scope-interaction';
const props = defineProps<{
  state: ScanProfile;
  locked?: boolean;
  feedback?: string;
  scope?: ScanScopeTelemetry | null;
  eye?: 'L' | 'R';
  timed?: boolean;
  calibratedControlDelayUs: number;
  amplitudeDefault?: number;
  amplitudeMax?: number;
  maxHz?: number | null;
  zigzagAmplitudeDefault?: [number, number] | null;
  zigzagAmplitudeMax?: [number, number] | null;
}>();
const emit = defineEmits<{ lock: [boolean]; patch: [ScopePatch]; resetAmplitude: [0 | 1] }>();
const state = computed(() => props.state);
const custom = computed(() => !!state.value.scan_fourier);
const zigzag = computed(() => !custom.value && state.value.scan_mode === 'zigzag');
const ring = computed(() => !custom.value && state.value.scan_mode === 'ellipse');
const sawtooth = computed(() => !custom.value && state.value.scan_mode === 'sawtooth');
const delayKey = computed(() => zigzag.value ? 'snake_control_delay_us' : 'saw_control_delay_us');
const storedDelay = computed(() => state.value[delayKey.value]);
const controlDelay = computed(() => storedDelay.value ?? props.calibratedControlDelayUs);
const cameraRate = computed(() => 1e6 / (2 * sweepUs(frequency.value)));
function setControlDelay(event: Event) {
  const input = event.target as HTMLInputElement;
  if (!Number.isFinite(input.valueAsNumber)) {
    input.value = String(controlDelay.value);
    return;
  }
  const delay = normalizeExposureDelayUs(input.valueAsNumber);
  input.value = String(delay);
  emit('patch', { [delayKey.value]: delay });
}
const frequencyRange = computed(() => scanFrequencyRange(state.value, props.maxHz));
const frequencyReset = computed(() => Math.min(DEFAULT_SCAN_PROFILE.scan_hz, frequencyRange.value.max));
const frequencyDetents = computed(() => [frequencyRange.value.max]);
const frequency = computed({
  get: () => scanFrequency(state.value, frequencyRange.value),
  set: value => {
    if (value !== frequency.value) emit('patch', scanFrequencyPatch(state.value, value, props.maxHz));
  },
});
const frequencyHint = computed(() => {
  const meaning = custom.value ? 'One full Fourier cycle.' : ring.value ? 'Orbits per second. The camera takes one frame every two orbits.' : 'Forward sweeps per second.';
  return `${meaning} Maximum ${frequencyRange.value.max.toFixed(SCAN_HZ_DIGITS)} Hz. Right-click restores ${frequencyReset.value.toFixed(SCAN_HZ_DIGITS)} Hz.`;
});
</script>
<template>
  <div class="scan-pattern">
    <ZigzagControls v-if="zigzag" :locked="locked" :feedback="feedback" @lock="emit('lock', $event)" :state="state" :max-hz="maxHz" :timed="timed" :amplitude-default="zigzagAmplitudeDefault"
      :amplitude-max="zigzagAmplitudeMax" @patch="emit('patch', $event)" @reset-amplitude="emit('resetAmplitude', $event)" />
    <template v-else>
      <div class="parameters">
        <RangeSlider v-model="frequency" tick-marks="both" :aria-label="ring ? 'Orbit frequency' : 'Scan frequency'" :aria-valuetext="`${frequency.toFixed(SCAN_HZ_DIGITS)} hertz`"
          :min="frequencyRange.min" :max="frequencyRange.max" :neutral="frequencyReset" :detents="frequencyDetents"
          :step="0.1" :max-fraction-digits="SCAN_HZ_DIGITS" :title="frequencyHint">
          <span>{{ custom ? 'Cycle frequency' : ring ? 'Orbit frequency' : 'Frequency' }}</span><span class="frequency-value">{{ frequency.toFixed(SCAN_HZ_DIGITS) }} Hz</span>
        </RangeSlider>
        <RangeSlider v-if="!custom" v-model="state.scan_amp" tick-marks="both" aria-label="Scan amplitude" :min="SCAN_AMP_RANGE.min" :max="amplitudeMax ?? SCAN_AMP_RANGE.max" :neutral="amplitudeDefault ?? .5" :step=".01" title="Half the total scan span in degrees. Right-click restores the calibrated default."><span>Amplitude</span><span>{{ state.scan_amp.toFixed(2) }}°</span></RangeSlider>
        <RangeSlider v-if="ring" v-model="state.scan_ratio" tick-marks="both" aria-label="Ring axis ratio" :min="0" :max="1" :neutral="1" :step=".01" :detents="[0]" title="Minor-to-major radius. Zero is a line."><span>Ratio</span><span>{{ state.scan_ratio > 0 ? state.scan_ratio.toFixed(2) : 'line' }}</span></RangeSlider>
      </div>
      <div class="direction-row">
        <ScanDial v-if="!custom" v-model="state.scan_axis_deg" :mode="state.scan_mode" :inverted="state.scan_invert" />
        <ScanDial v-model="state.scan_phase" />
        <span v-if="custom" class="custom-note">Fourier path · {{ state.scan_fourier?.harmonics.length }} harmonics</span>
        <UiButton v-if="custom" class="direction-options" icon="reverse" aria-label="Reverse scan" title="Rotate the Fourier path 180°" @click="emit('patch', reverseScanPatch(state))">Reverse path</UiButton>
        <div v-if="sawtooth" class="check-row direction-options" title="Subtract consecutive frames for an emitter that inverts its chips every frame.">
          <span>Alternating</span>
          <UiToggle label="Alternating" :model-value="state.alternating" @update:model-value="emit('patch', { alternating: $event })" />
        </div>
      </div>
    </template>
    <div v-if="ring" class="ring-timing">Camera {{ Number(cameraRate.toFixed(SCAN_HZ_DIGITS)) }} fps · Exposure 1 orbit</div>
    <div v-if="zigzag || sawtooth" class="delay-row" title="Timing compensation for the mirror response. Waveform exposure regions are nominal.">
      <RangeSlider label="Control delay" aria-label="Control delay" unit="µs"
        :model-value="controlDelay" :min="SCAN_EXPOSURE_DELAY_US_RANGE.min" :max="SCAN_EXPOSURE_DELAY_US_RANGE.max"
        :neutral="calibratedControlDelayUs" :step="100" :digits="0"
        @update:model-value="emit('patch', { [delayKey]: $event })" />
      <label>
        <input type="number" aria-label="Control delay in microseconds" :value="controlDelay" :min="SCAN_EXPOSURE_DELAY_US_RANGE.min"
          :max="SCAN_EXPOSURE_DELAY_US_RANGE.max" step="1" @change="setControlDelay" />
        <span>µs</span>
      </label>
      <UiButton :disabled="storedDelay == null" title="Restore the calibrated control delay"
        @click="emit('patch', { [delayKey]: null })">Calibrated<span v-if="storedDelay != null"> · {{ calibratedControlDelayUs }} µs</span></UiButton>
    </div>
    <ScanScope :state="state" :scope="scope" :timed="timed" :eye="eye" :fixed-window="zigzag || ring" :calibrated-control-delay-us="calibratedControlDelayUs" @patch="emit('patch', $event)" />
  </div>
</template>
<style scoped lang="scss">
.scan-pattern { width:100%; min-width:0; display:grid; gap:.4em; }
.parameters { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); column-gap:1em; row-gap:.35em; min-width:0; > * { min-width:0; } }
.direction-row { display:flex; flex-wrap:wrap; align-items:center; gap:.35em .65em; }
.direction-options { display:flex; flex-wrap:wrap; align-items:center; gap:.4em .65em; margin-inline-start:auto; }
.check-row { display:flex; align-items:center; gap:.4em; font-size:.75em; white-space:nowrap; }
.frequency-value { font-variant-numeric:tabular-nums; }
.ring-timing, .delay-row { font-size:.75em; }
.ring-timing { color:var(--text-muted); }
.delay-row, .delay-row label { display:flex; align-items:center; flex-wrap:wrap; gap:.35em .65em; }
.delay-row :deep(.range-slider-control) { flex:1; min-width:10em; margin:0; }
.delay-row input { width:8ch; padding:.15em .3em; color:inherit; background:var(--bg-canvas); border:1px solid var(--border); border-radius:4px; }
.custom-note { color:var(--text-muted); font-size:.7em; }
.parameters :deep(.range-slider-control) { margin:0; --range-slider-hit:2px; font-size:.78em; }
@media (max-width: 520px) {
  .parameters { grid-template-columns: minmax(0, 1fr); }
  .direction-row { flex-direction: column; align-items: stretch; }
}
</style>
