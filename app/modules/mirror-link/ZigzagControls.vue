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
function setBatch(value: number | Event) {
  const input = typeof value === 'number' ? null : value.target as HTMLInputElement;
  const wanted = typeof value === 'number' ? value : input!.valueAsNumber;
  const rows = Number.isFinite(wanted)
    ? nearestBatchRows(props.state, wanted, props.maxHz, props.timed)
    : props.state.zigzag_batch_rows;
  if (input) input.value = String(rows);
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

function setTiming(key: typeof timing.value[number]['key'], event: Event) {
  const input = event.target as HTMLInputElement;
  if (Number.isFinite(input.valueAsNumber)) {
    const value = Math.min(Number(input.max), Math.max(Number(input.min), Math.round(input.valueAsNumber)));
    emit('patch', { [key]: value });
    input.value = String(value);
  } else {
    input.value = String(props.state[key]);
  }
}

const axes = [
  { key: 'zigzag_amp_x', label: 'X amplitude', axis: 0 },
  { key: 'zigzag_amp_y', label: 'Y amplitude', axis: 1 },
] as const;
</script>

<template>
  <div class="controls">
    <div class="parameters">
      <div v-for="{ key, label, shortLabel, min, max } of timing" :key="key" class="timing" :class="{ 'ui-refused': refusedKey(key) }"
        :aria-invalid="invalid(key)" :title="refusedKey(key) ?? undefined">
        <RangeSlider tick-marks="both" :label="label" :aria-label="label" unit="µs"
          :model-value="state[key]" :min="min" :max="max"
          :neutral="Math.min(max, Math.max(min, defaults[key]))" :step="100" :digits="0" @update:model-value="emit('patch', { [key]: $event })">
          <span class="timing-label" :title="label">{{ shortLabel }}</span>
        </RangeSlider>
        <input type="number" :aria-label="`${label} in microseconds`" :value="state[key]"
          :min="min" :max="max" step="1" @change="setTiming(key, $event)" /><span class="unit">µs</span>
      </div>
      <RangeSlider editable tick-marks="both" label="Rows" aria-label="Snake rows" :class="{ 'ui-refused': refusedKey('zigzag_rows') }" :aria-invalid="invalid('zigzag_rows')" :title="refusedKey('zigzag_rows') ?? undefined"
        :model-value="state.zigzag_rows" :min="ZIGZAG_ROWS_RANGE.min" :max="maxRows"
        :neutral="Math.min(defaults.zigzag_rows, maxRows)" :step="1" :max-fraction-digits="0"
        @update:model-value="setRows" />
      <div v-if="state.zigzag_batch_rows > 0" class="timing batch"
        :title="`Minimum ${minBatchRows} rows per exposure. Snaps to sizes supported by the camera, including the last exposure.`">
        <RangeSlider tick-marks="both" label="Rows / exp" aria-label="Rows per exposure"
          :model-value="state.zigzag_batch_rows" :min="minBatchRows" :max="state.zigzag_rows"
          :neutral="defaultBatchRows ?? minBatchRows" :step="1" :digits="0"
          @update:model-value="setBatch"><span class="timing-label">Rows / exp</span></RangeSlider>
        <input type="number" aria-label="Rows per exposure value" :value="state.zigzag_batch_rows"
          :min="minBatchRows" :max="state.zigzag_rows" step="1" @change="setBatch" />
        <span class="unit">×{{ raster.batches }}</span>
      </div>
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
    </div>
    <div class="phase-row">
      <label class="option" :title="lockHint">
        <UiToggle label="Optical lock" :title="lockHint" :model-value="!!locked" @update:model-value="emit('lock', $event)" />
        <StateGlyph class="lock-glyph" :class="{ hidden: !glyph }" :state="glyph ?? 'idle'" :title="lockHint" />
        <span class="lock-label">{{ locked ? (feedback?.status ?? 'Armed') : 'Optical lock' }}</span>
      </label>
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
.controls { container-type:inline-size; }
.parameters { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:.35em 1em; min-width:0; }
.parameters :deep(.range-slider-control) { min-width:0; margin:0; --range-slider-hit:2px; font-size:.78em; }
.timing { display:flex; align-items:center; gap:.4em; min-width:0; }
.timing :deep(.range-slider-control) { flex:1; }
.timing-label { font-size:.92em; }
.timing input { box-sizing:border-box; width:8.75ch; padding:.15em .3em; color:inherit; background:var(--bg-canvas); border:1px solid var(--border); border-radius:4px; font-size:.78em; }
.batch input { width:5.5ch; }
.batch .unit { width:4ch; font-variant-numeric:tabular-nums; }
.frame-timing, .option, .unit { font-size:.75em; }
.frame-timing { min-inline-size:23ch; font-variant-numeric:tabular-nums; }
.option { display:flex; align-items:center; gap:.35em; }
.phase-row { display:flex; flex-wrap:wrap; align-items:center; gap:.35em .65em; }
.row-dial { --ui-dial-size:46px; font-size:.78em; }
.hidden { visibility:hidden; }
.lock-label { min-inline-size:12ch; }
@container (max-width: 335px) {
  .parameters { grid-template-columns:minmax(0,1fr); }
  .row-dial { --ui-dial-size:38px; }
}
</style>
