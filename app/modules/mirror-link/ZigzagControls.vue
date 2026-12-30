<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from 'vue';
import RangeSlider from '@src/ui/RangeSlider.vue';
import UiDial from '@src/ui/UiDial.vue';
import UiToggle from '@src/ui/UiToggle.vue';
import StateGlyph from '@src/components/StateGlyph.vue';
import { refusedTitle } from '@lib/motion-status';
import { DEFAULT_ZIGZAG_PROFILE, type ScanProfile, type ScanRefusal } from './contract';
import { SCAN_AMP_RANGE, ZIGZAG_PERIOD_US_RANGE, ZIGZAG_ROWS_RANGE } from './scan';
import { defaultZigzagBatchRows, nearestBatchRows, zigzagCadenceWarning } from './scan-controls';
import ScanDial from './ScanDial.vue';
import { lockGlyph, lockTitle, type LockFeedback } from './optical-lock';
import { rasterTiming } from './raster-timing';
import type { ScopePatch } from './scope-interaction';

const props = defineProps<{
  state: ScanProfile;
  locked?: boolean;
  feedback?: LockFeedback | null;
  amplitudeDefault?: [number, number] | null;
  amplitudeMax?: [number, number] | null;
  maxHz?: number | null;
  timed?: boolean;
  refused?: ScanRefusal | null;
  /** Why the amplitude is off. */
  waiting?: string;
}>();
const refusedKey = (key: string) =>
  props.refused?.keys.includes(key) ? refusedTitle(props.refused.fault, props.refused.detail) : null;
const invalid = (key: string) => refusedKey(key) ? 'true' : undefined;
const emit = defineEmits<{ lock: [boolean]; patch: [ScopePatch]; resetAmplitude: [0 | 1] }>();
const defaults = DEFAULT_ZIGZAG_PROFILE;
const raster = computed(() => rasterTiming(props.state));
const periodMs = computed(() => raster.value.periodUs / 1000);
const cadenceWarning = computed(() => zigzagCadenceWarning(props.state, props.maxHz, props.timed));
const defaultBatchRows = computed(() => defaultZigzagBatchRows(props.state, props.maxHz, props.timed));
const batchTitle = computed(() => defaultBatchRows.value === null ? 'No batch size fits this timing' : 'Batch rows');
const lockHint = computed(() => lockTitle(props.locked ? props.feedback : null, raster.value));
const glyph = computed(() => props.locked && props.feedback ? lockGlyph(props.feedback) : null);
const minBatchRows = computed(() => defaultBatchRows.value ?? props.state.zigzag_rows);
const maxRows = computed(() => Math.min(ZIGZAG_ROWS_RANGE.max,
  Math.floor((ZIGZAG_PERIOD_US_RANGE.max - props.state.zigzag_flyback_blank_us) /
    raster.value.strideUs)));

function setRows(rows: number) {
  const batch = props.state.zigzag_batch_rows;
  emit('patch', {
    zigzag_rows: rows,
    zigzag_batch_rows: batch === 0 ? 0 : nearestBatchRows({ ...props.state, zigzag_rows: rows }, batch, props.maxHz, props.timed),
  });
}
function setBatch(wanted: number) {
  const rows = nearestBatchRows(props.state, wanted, props.maxHz, props.timed);
  if (rows !== props.state.zigzag_batch_rows) emit('patch', { zigzag_batch_rows: rows });
}
const timing = computed(() => {
  const state = props.state;
  const maxStride = Math.floor((ZIGZAG_PERIOD_US_RANGE.max - state.zigzag_flyback_blank_us) / state.zigzag_rows);
  return [
    { key: 'zigzag_row_duration_us', label: 'Row duration', shortLabel: 'Row time', min: 1, max: maxStride - state.zigzag_row_blank_us },
    { key: 'zigzag_row_blank_us', label: 'Row blank', shortLabel: 'Row blank', min: 0, max: maxStride - state.zigzag_row_duration_us },
    { key: 'zigzag_flyback_blank_us', label: 'Flyback blank', shortLabel: 'Flyback', min: 0,
      max: ZIGZAG_PERIOD_US_RANGE.max - state.zigzag_rows * raster.value.strideUs },
  ] as const;
});

const axes = [
  { key: 'zigzag_amp_x', label: 'X amplitude', axis: 0 },
  { key: 'zigzag_amp_y', label: 'Y amplitude', axis: 1 },
] as const;
</script>

<template>
  <div class="controls">
    <div class="parameters">
      <RangeSlider v-for="{ key, label, shortLabel, min, max } of timing" :key="key" editable tick-marks="both" :label="shortLabel" :aria-label="label" unit="µs"
        :class="{ 'ui-refused': refusedKey(key) }" :aria-invalid="invalid(key)" :title="refusedKey(key) ?? label"
        :model-value="state[key]" :min="min" :max="max"
        :neutral="Math.min(max, Math.max(min, defaults[key]))" :step="100" :digits="0" @update:model-value="emit('patch', { [key]: $event })" />
      <RangeSlider editable tick-marks="both" label="Rows" aria-label="Snake rows" :class="{ 'ui-refused': refusedKey('zigzag_rows') }" :aria-invalid="invalid('zigzag_rows')" :title="refusedKey('zigzag_rows') ?? undefined"
        :model-value="state.zigzag_rows" :min="ZIGZAG_ROWS_RANGE.min" :max="maxRows"
        :neutral="Math.min(defaults.zigzag_rows, maxRows)" :step="1" :max-fraction-digits="0"
        @update:model-value="setRows" />
      <RangeSlider v-if="state.zigzag_batch_rows > 0" editable tick-marks="both" label="Rows / exp" aria-label="Rows per exposure" :unit="`×${raster.batches}`"
        :title="`Minimum ${minBatchRows} rows per exposure. Snaps to sizes supported by the camera, including the last exposure.`"
        :model-value="state.zigzag_batch_rows" :min="minBatchRows" :max="state.zigzag_rows"
        :neutral="defaultBatchRows ?? minBatchRows" :step="1" :digits="0" @update:model-value="setBatch" />
      <RangeSlider v-for="{ key, label, axis } in axes" :key="key" editable external-reset tick-marks="both" :label="label"
        unit="°" :model-value="state[key]" :min="SCAN_AMP_RANGE.min" :max="amplitudeMax?.[axis] ?? SCAN_AMP_RANGE.max"
        :neutral="amplitudeDefault?.[axis] ?? defaults[key]" :step=".01"
        :class="{ 'ui-refused': refusedKey(key) }" :aria-invalid="invalid(key)"
        :disabled="!!waiting" :title="waiting ?? refusedKey(key) ?? 'Half the scan span in degrees. Right-click restores the field-of-view preset.'"
        @update:model-value="emit('patch', { [key]: $event })" @reset="emit('resetAmplitude', axis)" />
    </div>
    <div class="phase-row">
      <span class="frame-timing">Frame period {{ periodMs.toFixed(3) }} ms</span>
      <StateGlyph :class="{ hidden: !cadenceWarning }" state="warning" :title="cadenceWarning ?? undefined" />
      <label class="option" :title="batchTitle">
        <span>Batch rows</span>
        <UiToggle label="Batch rows" :title="batchTitle" :model-value="state.zigzag_batch_rows > 0" :disabled="state.zigzag_batch_rows === 0 && defaultBatchRows === null"
          @update:model-value="emit('patch', { zigzag_batch_rows: $event ? (defaultBatchRows ?? 0) : 0 })" />
      </label>
      <label class="option">
        <span>Ambient enhancement</span>
        <UiToggle label="Ambient enhancement" :model-value="state.zigzag_ambient"
          @update:model-value="emit('patch', { zigzag_ambient: $event })" />
      </label>
      <label class="option" :title="lockHint">
        <UiToggle label="Optical lock" :title="lockHint" :model-value="!!locked" @update:model-value="emit('lock', $event)" />
        <StateGlyph class="lock-glyph" :class="{ hidden: !glyph }" :state="glyph ?? 'idle'" :title="lockHint" />
        <span class="lock-label">{{ locked ? (feedback?.status ?? 'Armed') : 'Optical lock' }}</span>
      </label>
    </div>
    <div class="phase-row dials">
      <ScanDial :model-value="state.zigzag_phase" phase-label="Fine phase"
        @update:model-value="emit('patch', { zigzag_phase: $event })" />
      <UiDial class="row-dial" kind="phase" cyclic-unit="rows" label="Whole-row phase" title="Row phase"
        annotations="right" :model-value="state.zigzag_row_phase" :min="0" :max="state.zigzag_rows"
        :digits="0" :step="1" :neutral="0"
        @update:model-value="emit('patch', { zigzag_row_phase: $event })" />
    </div>
  </div>
</template>

<style scoped>
.controls { display: grid; gap: var(--sp-4); }
.parameters { display: grid; grid-template-columns: repeat(auto-fit, minmax(var(--w-slider-min), 1fr)); gap: var(--sp-2) var(--sp-4); }
.frame-timing, .option { font-size: var(--fs-label); white-space: nowrap; }
.frame-timing { min-inline-size: 23ch; font-variant-numeric: tabular-nums; }
.option { display: flex; align-items: center; gap: var(--sp-4); }
.phase-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-2) var(--sp-8); }
.dials { gap: var(--sp-4); }
.row-dial { --ui-dial-size: var(--w-dial); font-size: var(--fs-label); }
.hidden { visibility: hidden; }
.lock-label { min-inline-size: 12ch; }
</style>
