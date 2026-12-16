<script setup lang="ts">
import { computed } from 'vue';
import RangeSlider from '../../../../app/src/ui/RangeSlider.vue';

const props = defineProps<{
  modelValue: number;
  label: string;
  unit: string;
  min: number;
  max: number;
  digits: number;
  step: number;
  neutral?: number;
  detents?: number[];
  tickMarks?: 'none' | 'major' | 'both';
  disabled?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [number] }>();
const readout = computed(() => `${props.modelValue.toFixed(props.digits)}${props.unit === '°' ? '' : ' '}${props.unit}`);
</script>

<template>
  <RangeSlider
    class="ui-slider"
    :aria-label="label"
    :aria-valuetext="readout"
    :model-value="modelValue"
    :min="min"
    :max="max"
    :step="step"
    :max-fraction-digits="digits"
    :neutral="neutral"
    :detents="detents"
    :tick-marks="tickMarks"
    :disabled="disabled"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <span>{{ label }}</span>
    <span class="readout">{{ readout }}</span>
  </RangeSlider>
</template>

<style scoped>
.ui-slider {
  --tint-2: var(--ui-surface);
  --tint-4: var(--ui-border);
  --theme: var(--ui-focus);
  --range-slider-height: var(--ui-control-height);
  --range-slider-hit: 0px;
  --range-slider-focus-rail: 6px;
  --range-slider-radius: var(--ui-radius);
  --range-slider-border-shadow: inset 0 0 0 1px var(--tint-4);
  --range-slider-outline-offset: 0px;
  --range-slider-inline-padding: 8px;
  --range-slider-marker-height: 5px;
  --range-slider-marker-half-width: 5px;
  min-width: 0;
  line-height: var(--ui-control-line-height);
}
.readout {
  font-family: var(--ui-mono);
}
:global(.ui-next[data-appearance="light"] .ui-slider) {
  --range-slider-fill: white;
}
</style>
