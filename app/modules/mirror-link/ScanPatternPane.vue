<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from 'vue';
import UiButton from '@src/ui/UiButton.vue';
import UiToggle from '@src/ui/UiToggle.vue';
import RangeSlider from '@src/ui/RangeSlider.vue';
import { DEFAULT_SCAN_PROFILE, type ScanProfile, type ScanScopeTelemetry } from './contract';
import { SCAN_AMP_RANGE, SCAN_HZ_DIGITS, triangleSweepUs } from './scan';
import { reverseScanPatch, scanFrequency, scanFrequencyPatch, scanFrequencyRange } from './scan-controls';
import ScanDial from './ScanDial.vue';
import ScanScope from './ScanScope.vue';
import type { ScopePatch } from './scope-interaction';
const props = defineProps<{
  state: ScanProfile;
  scope?: ScanScopeTelemetry | null;
  eye?: 'L' | 'R';
  timed?: boolean;
  amplitudeDefault?: number;
  amplitudeMax?: number;
  maxHz?: number | null;
}>();
const emit = defineEmits<{ patch: [ScopePatch] }>();
const state = computed(() => props.state);
const custom = computed(() => !!state.value.scan_fourier);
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
  const meaning = custom.value ? 'One full Fourier cycle.' : 'Base frequency. A triangle cycle includes two sweeps.';
  return `${meaning} Maximum ${frequencyRange.value.max.toFixed(SCAN_HZ_DIGITS)} Hz. Right-click restores ${frequencyReset.value.toFixed(SCAN_HZ_DIGITS)} Hz.`;
});
const legDurations = computed(() => triangleSweepUs(state.value.scan_hz, state.value.tri_rise_share));
const risePercent = computed({
  get: () => (state.value.tri_rise_share ?? .5) * 100,
  set: value => {
    const share = Math.max(0, Math.min(1, value / 100));
    const [rise, fall] = triangleSweepUs(state.value.scan_hz, share);
    let tri_trigger_rise = rise > 0 && state.value.tri_trigger_rise !== false;
    let tri_trigger_fall = fall > 0 && state.value.tri_trigger_fall !== false;
    if (!tri_trigger_rise && !tri_trigger_fall) { tri_trigger_rise = rise > 0; tri_trigger_fall = !tri_trigger_rise; }
    emit('patch', { tri_rise_share: share, tri_trigger_rise, tri_trigger_fall });
  },
});
function triggerOn(leg: 0 | 1) { return legDurations.value[leg] > 0 && state.value[leg === 0 ? 'tri_trigger_rise' : 'tri_trigger_fall'] !== false; }
function triggerLocked(leg: 0 | 1) {
  return !legDurations.value[leg] || (triggerOn(leg) && !triggerOn(leg === 0 ? 1 : 0));
}
function setTrigger(leg: 0 | 1, active: boolean) {
  if (!triggerLocked(leg)) emit('patch', { [leg === 0 ? 'tri_trigger_rise' : 'tri_trigger_fall']: active });
}
function legDuration(leg: 0 | 1) { return legDurations.value[leg] ? `${(legDurations.value[leg] / 1000).toFixed(2)} ms` : 'Instant reset'; }

function syncChanged(sync: boolean) {
  const patch: ScopePatch = { tri_window_sync: sync };
  if (sync) {
    patch.tri_window_fall = [...state.value.tri_window_rise];
    const offset = state.value.tri_exposure_delay_us?.[0] ?? 0;
    patch.tri_exposure_delay_us = [offset, offset];
  }
  emit('patch', patch);
}
</script>
<template>
  <div class="scan-pattern">
    <div class="parameters">
      <RangeSlider v-model="frequency" tick-marks="both" aria-label="Scan frequency" :aria-valuetext="`${frequency.toFixed(SCAN_HZ_DIGITS)} hertz`"
        :min="frequencyRange.min" :max="frequencyRange.max" :neutral="frequencyReset" :detents="frequencyDetents"
        :step="0.1" :max-fraction-digits="SCAN_HZ_DIGITS" :title="frequencyHint">
        <span>{{ custom ? 'Cycle frequency' : 'Frequency' }}</span><span class="frequency-value">{{ frequency.toFixed(SCAN_HZ_DIGITS) }} Hz</span>
      </RangeSlider>
      <RangeSlider v-if="!custom" v-model="state.scan_amp" tick-marks="both" aria-label="Scan amplitude" :min="SCAN_AMP_RANGE.min" :max="amplitudeMax ?? SCAN_AMP_RANGE.max" :neutral="amplitudeDefault ?? .5" :step=".01" title="Half the total scan span in degrees; ellipse radius. Right-click restores the calibrated default."><span>Amplitude</span><span>{{ state.scan_amp.toFixed(2) }}°</span></RangeSlider>
      <RangeSlider v-if="!custom && state.scan_mode === 'ellipse'" v-model="state.scan_ratio" tick-marks="both" aria-label="Ellipse ratio" :min="0" :max="1" :neutral="1" :step=".01" :detents="[0]" title="Minor-to-major ellipse radius. Zero is a line."><span>Ratio</span><span>{{ state.scan_ratio > 0 ? state.scan_ratio.toFixed(2) : 'line' }}</span></RangeSlider>
    </div>
    <div v-if="!custom && state.scan_mode === 'triangle'" class="triangle-timing">
      <RangeSlider v-model="risePercent" tick-marks="both" aria-label="Forward share of scan period" :min="0" :max="100" :neutral="50" :step="1" :max-fraction-digits="1" :detents="[50]" title="Divide the full cycle between forward and return motion. A 0% leg is an instant commanded reset; physical mirror response still takes time."><span>F {{ risePercent.toFixed(0) }}% · R {{ (100-risePercent).toFixed(0) }}%</span><span>Cycle split</span></RangeSlider>
      <div class="leg-triggers" aria-label="Exposure triggers by sweep">
        <div v-for="leg in ([0,1] as const)" :key="leg" class="leg-trigger">
          <span>{{ leg === 0 ? 'Forward' : 'Return' }} · {{ legDuration(leg) }}</span>
          <UiToggle :label="`${leg === 0 ? 'Forward' : 'Return'} exposure trigger`"
            :model-value="triggerOn(leg)" :disabled="triggerLocked(leg)"
            :title="!legDurations[leg] ? 'An instant commanded reset cannot trigger an exposure.' : triggerLocked(leg) ? 'At least one sweep must trigger an exposure each cycle.' : 'Enable or disable exposure on this sweep.'"
            @update:model-value="setTrigger(leg, $event)" />
        </div>
      </div>
    </div>
    <div class="direction-row">
      <ScanDial v-if="!custom" v-model="state.scan_axis_deg" :mode="state.scan_mode" :inverted="state.scan_invert" />
      <ScanDial v-model="state.scan_phase" />
      <span v-if="custom" class="custom-note">Fourier path · {{ state.scan_fourier?.harmonics.length }} harmonics</span>
      <div v-if="custom || state.scan_mode === 'triangle'" class="direction-options">
        <UiButton v-if="custom" icon="reverse" aria-label="Reverse scan" title="Rotate the Fourier path 180°" @click="emit('patch', reverseScanPatch(state))">Reverse path</UiButton>
        <div v-else class="check-row" title="Use the same relative exposure window and timing offset on both sweeps.">
          <span>Sync windows</span>
          <UiToggle label="Sync windows" :model-value="state.tri_window_sync" @update:model-value="syncChanged" />
        </div>
      </div>
    </div>
    <ScanScope :state="state" :scope="scope" :timed="timed" :eye="eye" @patch="emit('patch', $event)" />
  </div>
</template>
<style scoped lang="scss">
.scan-pattern { width:100%; min-width:0; display:grid; gap:.4em; }
.parameters { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); column-gap:1em; row-gap:.35em; min-width:0; > * { min-width:0; } }
.direction-row { display:flex; flex-wrap:wrap; align-items:center; gap:.35em .65em; }
.direction-options { display:flex; flex-wrap:wrap; align-items:center; gap:.4em .65em; margin-inline-start:auto; }
.check-row { display:flex; align-items:center; gap:.4em; font-size:.75em; white-space:nowrap; }
.frequency-value { font-variant-numeric:tabular-nums; }
.triangle-timing { display:grid; gap:.35em; min-width:0; }
.triangle-timing :deep(.range-slider-control) { margin:0; --range-slider-hit:2px; font-size:.73em; }
.leg-triggers { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:.5em; }
.leg-trigger { display: flex; align-items: center; justify-content: space-between; gap: .4em; min-width: 0; font-size: .75em; }
.custom-note { color:var(--text-muted); font-size:.7em; }
.parameters :deep(.range-slider-control) { margin:0; --range-slider-hit:2px; font-size:.78em; }
@media (max-width: 520px) {
  .parameters, .leg-triggers { grid-template-columns: minmax(0, 1fr); }
  .direction-row { flex-direction: column; align-items: stretch; }
}
</style>
