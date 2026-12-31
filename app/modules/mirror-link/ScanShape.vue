<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- The waveform of an eye and its size: always four rows, whatever the waveform. -->
<script setup lang="ts">
import { computed } from 'vue';
import RangeSlider from '@src/ui/RangeSlider.vue';
import UiRow from '@src/ui/UiRow.vue';
import UiSegmented from '@src/ui/UiSegmented.vue';
import UiToggle from '@src/ui/UiToggle.vue';
import { DEFAULT_SCAN_PROFILE, DEFAULT_ZIGZAG_PROFILE, type ScanProfile, type ScanRefusal } from './contract';
import { SCAN_AMP_RANGE, SCAN_HZ_DIGITS, ZIGZAG_PERIOD_US_RANGE, ZIGZAG_ROWS_RANGE } from './scan';
import { nearestBatchRows, refusedAttrs, SCAN_PATTERNS, scanFrequency, scanFrequencyPatch, scanFrequencyRange } from './scan-controls';
import { rasterTiming } from './raster-timing';

const props = defineProps<{
  state: ScanProfile;
  eye: 'L' | 'R';
  timed?: boolean;
  refused?: ScanRefusal | null;
  amplitudeDefault?: number;
  amplitudeMax?: number;
  maxHz?: number | null;
  zigzagAmplitudeDefault?: [number, number] | null;
  zigzagAmplitudeMax?: [number, number] | null;
  /** Why the Snake's amplitude is off. */
  waiting?: string;
}>();
const emit = defineEmits<{ patch: [Partial<ScanProfile>]; resetAmplitude: [0 | 1] }>();
const refused = (key: string, title?: string) => refusedAttrs(props.refused, key, title);
const ring = computed(() => props.state.scan_mode === 'ellipse');

const frequencyRange = computed(() => scanFrequencyRange(props.state, props.maxHz));
const frequencyReset = computed(() => Math.min(DEFAULT_SCAN_PROFILE.scan_hz, frequencyRange.value.max));
const frequencyDetents = computed(() => [frequencyRange.value.max]);
const frequency = computed({
  get: () => scanFrequency(props.state, frequencyRange.value),
  set: value => {
    if (value !== frequency.value) emit('patch', scanFrequencyPatch(props.state, value, props.maxHz));
  },
});
const frequencyHint = computed(() => {
  const meaning = ring.value ? 'Orbits per second. The camera takes one frame every two orbits.' : 'Forward sweeps per second.';
  return `${meaning} Maximum ${frequencyRange.value.max.toFixed(SCAN_HZ_DIGITS)} Hz. Right-click restores ${frequencyReset.value.toFixed(SCAN_HZ_DIGITS)} Hz.`;
});
const ALTERNATING_TITLE = 'Subtract consecutive frames · for emitters that invert every frame';

const axes = [
  { key: 'zigzag_amp_x', label: 'X amplitude', axis: 0 },
  { key: 'zigzag_amp_y', label: 'Y amplitude', axis: 1 },
] as const;
const maxRows = computed(() => Math.min(ZIGZAG_ROWS_RANGE.max,
  Math.floor((ZIGZAG_PERIOD_US_RANGE.max - props.state.zigzag_flyback_blank_us) / rasterTiming(props.state).strideUs)));
function setRows(rows: number) {
  const batch = props.state.zigzag_batch_rows;
  emit('patch', {
    zigzag_rows: rows,
    zigzag_batch_rows: batch === 0 ? 0 : nearestBatchRows({ ...props.state, zigzag_rows: rows }, batch, props.maxHz, props.timed),
  });
}
</script>

<template>
  <div class="scan-shape">
    <UiSegmented wide :label="`${eye} scan pattern`" :options="SCAN_PATTERNS" :model-value="state.scan_mode"
      @update:model-value="$event && emit('patch', { scan_mode: $event })" />
    <template v-if="state.scan_mode === 'zigzag'">
      <RangeSlider v-for="{ key, label, axis } in axes" :key="key" editable external-reset tick-marks="both" :label="label"
        unit="°" :model-value="state[key]" :min="SCAN_AMP_RANGE.min" :max="zigzagAmplitudeMax?.[axis] ?? SCAN_AMP_RANGE.max"
        :neutral="zigzagAmplitudeDefault?.[axis] ?? DEFAULT_ZIGZAG_PROFILE[key]" :step=".01"
        v-bind="refused(key, waiting ?? 'Half the scan span in degrees. Right-click restores the field-of-view preset.')"
        :disabled="!!waiting" @update:model-value="emit('patch', { [key]: $event })" @reset="emit('resetAmplitude', axis)" />
      <RangeSlider editable tick-marks="both" label="Rows" aria-label="Snake rows" v-bind="refused('zigzag_rows')"
        :model-value="state.zigzag_rows" :min="ZIGZAG_ROWS_RANGE.min" :max="maxRows"
        :neutral="Math.min(DEFAULT_ZIGZAG_PROFILE.zigzag_rows, maxRows)" :step="1" :max-fraction-digits="0"
        @update:model-value="setRows" />
    </template>
    <template v-else>
      <RangeSlider v-model="frequency" tick-marks="both" v-bind="refused('scan_hz', frequencyHint)" :aria-label="ring ? 'Orbit frequency' : 'Scan frequency'" :aria-valuetext="`${frequency.toFixed(SCAN_HZ_DIGITS)} hertz`"
        :min="frequencyRange.min" :max="frequencyRange.max" :neutral="frequencyReset" :detents="frequencyDetents"
        :step="0.1" :max-fraction-digits="SCAN_HZ_DIGITS">
        <span>Freq</span><span class="frequency-value">{{ frequency.toFixed(SCAN_HZ_DIGITS) }} <span class="text-unit">Hz</span></span>
      </RangeSlider>
      <RangeSlider :model-value="state.scan_amp" tick-marks="both" aria-label="Scan amplitude" v-bind="refused('scan_amp', 'Half the total scan span in degrees. Right-click restores the calibrated default.')"
        :min="SCAN_AMP_RANGE.min" :max="amplitudeMax ?? SCAN_AMP_RANGE.max" :neutral="amplitudeDefault ?? .5" :step=".01"
        @update:model-value="emit('patch', { scan_amp: $event })">
        <span>Amp</span><span>{{ state.scan_amp.toFixed(2) }}°</span>
      </RangeSlider>
      <RangeSlider v-if="ring" :model-value="state.scan_ratio" tick-marks="both" aria-label="Ring axis ratio" v-bind="refused('scan_ratio', 'Minor-to-major radius. Zero is a line.')"
        :min="0" :max="1" :neutral="1" :step=".01" :detents="[0]" @update:model-value="emit('patch', { scan_ratio: $event })">
        <span>Ratio</span><span>{{ state.scan_ratio > 0 ? state.scan_ratio.toFixed(2) : 'line' }}</span>
      </RangeSlider>
      <UiRow v-else label="Alternating" :title="ALTERNATING_TITLE">
        <UiToggle label="Alternating" :title="ALTERNATING_TITLE" :model-value="state.alternating" @update:model-value="emit('patch', { alternating: $event })" />
      </UiRow>
    </template>
  </div>
</template>

<style scoped>
.scan-shape { display: grid; row-gap: var(--sp-2); min-inline-size: 0; }
.frequency-value { font-variant-numeric: tabular-nums; }
</style>
