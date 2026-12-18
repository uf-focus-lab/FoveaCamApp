<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, ref } from 'vue';
import UiDial from '@src/ui/UiDial.vue';
import { convertAngle, otherAngleUnit, type AngleUnit } from '@src/ui/angle-units';
import { DEFAULT_SCAN_PROFILE, type ScanMode } from './contract';
import { normalizeAxisDeg, normalizeScanPhase, SCAN_AXIS_RANGE, SCAN_PHASE_RANGE } from './scan';
import { compassStep } from './scope-interaction';

const props = defineProps<{
  modelValue: number;
  mode?: ScanMode | "linear";
  inverted?: boolean;
  phaseLabel?: string;
  /** Tooltip of a planner refusal that names this dial. */
  refusal?: string | null;
}>();
const emit = defineEmits<{ 'update:modelValue': [number] }>();
const phase = computed(() => props.mode === undefined);
const nativeUnit = computed<AngleUnit>(() => phase.value ? 'rad' : 'deg');
const unit = ref<AngleUnit>(nativeUnit.value);
const inversion = computed(() => props.inverted ? 180 : 0);
const limits = computed(() => phase.value ? SCAN_PHASE_RANGE : SCAN_AXIS_RANGE);
const axisZero = computed(() => props.mode === "linear" ? 90 : props.mode ? 0 : undefined);
const label = computed(() => phase.value ? props.phaseLabel ?? 'Schedule phase' : 'Scan axis');

function axisInDialRange(value: number) {
  const axis = normalizeAxisDeg(value + inversion.value);
  // UiDial displays a min-inclusive cycle. The executable axis includes +180 instead.
  return axis === SCAN_AXIS_RANGE.max ? SCAN_AXIS_RANGE.min : axis;
}

const nativeValue = computed(() => phase.value ? normalizeScanPhase(props.modelValue) : axisInDialRange(props.modelValue));
const neutral = computed(() => phase.value ? DEFAULT_SCAN_PROFILE.scan_phase : axisInDialRange(DEFAULT_SCAN_PROFILE.scan_axis_deg));
const displayedValue = computed(() => convertAngle(nativeValue.value, nativeUnit.value, unit.value));

function update(value: number) {
  // The field emits its new unit before emitting the converted display value.
  const previousUnit = otherAngleUnit(unit.value);
  const roundTrip = convertAngle(convertAngle(nativeValue.value, nativeUnit.value, previousUnit), previousUnit, unit.value);
  if (value === displayedValue.value || value === roundTrip) return;
  const canonical = convertAngle(value, unit.value, nativeUnit.value);
  const next = phase.value ? normalizeScanPhase(canonical) : normalizeAxisDeg(canonical - inversion.value);
  if (next !== props.modelValue) emit('update:modelValue', next);
}

function keyboardAngle(angle: number, direction: -1 | 1, fine: boolean) {
  return phase.value ? angle + direction * (fine ? .001 : .01) : compassStep(angle, direction, fine);
}
</script>

<template>
  <div class="scan-dial-frame" :class="{ 'ui-refused': refusal }" :title="refusal ?? undefined"
    :aria-invalid="refusal ? 'true' : undefined">
  <UiDial v-model:unit="unit" class="scan-dial"
    :model-value="displayedValue" :kind="phase ? 'phase' : 'direction'" :label="label"
    :title="phase ? label : 'Axis'" annotations="right" swappable-unit
    :min="limits.min" :max="limits.max" :digits="phase ? 3 : 1" :step="phase ? .01 : 1"
    :zero-angle="axisZero" :neutral="neutral" :continuous-pointer="phase" :keyboard-angle="keyboardAngle"
    @update:model-value="update" />
  </div>
</template>

<style scoped>
.scan-dial-frame { display: inline-flex; }
.scan-dial { --ui-dial-size: 46px; font-size: .78em; }
@media (max-width: 520px) {
  .scan-dial { --ui-dial-size: 38px; }
  .scan-dial :deep(.annotations) {
    --dial-note-padding: 1px;
    --dial-note-gap: 1px;
    --dial-unit-width: 21px;
    --dial-warning-width: 10px;
  }
  .scan-dial :deep(.well) { min-width: 0; }
}
</style>
