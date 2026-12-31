<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from 'vue';
import RangeSlider from '@src/ui/RangeSlider.vue';
import UiDial from '@src/ui/UiDial.vue';
import UiRow from '@src/ui/UiRow.vue';
import UiToggle from '@src/ui/UiToggle.vue';
import StateGlyph from '@src/components/StateGlyph.vue';
import { DEFAULT_ZIGZAG_PROFILE, type ScanProfile, type ScanRefusal } from './contract';
import { ZIGZAG_PERIOD_US_RANGE } from './scan';
import { defaultZigzagBatchRows, nearestBatchRows, refusedAttrs } from './scan-controls';
import ScanDial from './ScanDial.vue';
import { lockGlyph, lockTitle, type LockFeedback } from './optical-lock';
import { rasterTiming } from './raster-timing';
import type { ScopePatch } from './scope-interaction';

const props = defineProps<{
  state: ScanProfile;
  locked?: boolean;
  feedback?: LockFeedback | null;
  maxHz?: number | null;
  timed?: boolean;
  refused?: ScanRefusal | null;
  /** In two rows. */
  compact?: boolean;
}>();
const emit = defineEmits<{ lock: [boolean]; patch: [ScopePatch] }>();
const defaults = DEFAULT_ZIGZAG_PROFILE;
const raster = computed(() => rasterTiming(props.state));
const defaultBatchRows = computed(() => defaultZigzagBatchRows(props.state, props.maxHz, props.timed));
const batchTitle = computed(() => defaultBatchRows.value === null ? 'No batch size fits this timing' : 'Batch rows');
const lockHint = computed(() => lockTitle(props.locked ? props.feedback : null, raster.value));
const glyph = computed(() => props.locked && props.feedback ? lockGlyph(props.feedback) : null);
const minBatchRows = computed(() => defaultBatchRows.value ?? props.state.zigzag_rows);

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
</script>

<template>
  <div class="controls" :class="{ compact }">
    <div class="parameters">
      <RangeSlider v-for="{ key, label, shortLabel, min, max } of timing" :key="key" editable tick-marks="both" :label="shortLabel" :aria-label="label" unit="µs"
        v-bind="refusedAttrs(refused, key, label)"
        :model-value="state[key]" :min="min" :max="max"
        :neutral="Math.min(max, Math.max(min, defaults[key]))" :step="100" :digits="0" @update:model-value="emit('patch', { [key]: $event })" />
      <RangeSlider v-if="state.zigzag_batch_rows > 0" editable tick-marks="both" label="Rows / exp" aria-label="Rows per exposure" :unit="`×${raster.batches}`"
        :title="`Minimum ${minBatchRows} rows per exposure. Snaps to sizes supported by the camera, including the last exposure.`"
        :model-value="state.zigzag_batch_rows" :min="minBatchRows" :max="state.zigzag_rows"
        :neutral="defaultBatchRows ?? minBatchRows" :step="1" :digits="0" @update:model-value="setBatch" />
    </div>
    <div class="options">
      <UiRow inline label="Batch" :title="batchTitle">
        <UiToggle label="Batch rows" :title="batchTitle" :model-value="state.zigzag_batch_rows > 0" :disabled="state.zigzag_batch_rows === 0 && defaultBatchRows === null"
          @update:model-value="emit('patch', { zigzag_batch_rows: $event ? (defaultBatchRows ?? 0) : 0 })" />
      </UiRow>
      <UiRow inline label="Ambient" title="Ambient enhancement">
        <UiToggle label="Ambient enhancement" title="Ambient enhancement" :model-value="state.zigzag_ambient"
          @update:model-value="emit('patch', { zigzag_ambient: $event })" />
      </UiRow>
      <UiRow class="lock" inline :label="locked ? (feedback?.status ?? 'Armed') : 'Optical lock'" :title="lockHint">
        <StateGlyph class="lock-glyph" :class="{ hidden: !glyph }" :state="glyph ?? 'idle'" :title="lockHint" />
        <UiToggle label="Optical lock" :title="lockHint" :model-value="!!locked" @update:model-value="emit('lock', $event)" />
      </UiRow>
    </div>
    <div class="dials">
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
.controls { display: grid; align-content: start; gap: var(--sp-4); }
/* Two rows, with or without the size of a batch. */
.parameters { display: grid; grid-template-columns: repeat(2, var(--w-slider-min)); gap: var(--sp-2) var(--sp-4); }
.compact {
  grid-template-columns: max-content minmax(0, 1fr);
  .parameters { grid-column: 1 / -1; grid-template-columns: repeat(4, minmax(0, var(--w-slider-min))); }
}
.options { display: flex; justify-content: space-between; gap: var(--sp-12); }
.options > * { flex: none; }
/* As wide as its longest state, the toggle at its end. */
.options > .lock { inline-size: 22ch; }
.dials { display: flex; gap: var(--sp-4); }
.row-dial { font-size: var(--fs-label); }
.hidden { visibility: hidden; }
</style>
