<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import { visitFieldWidth } from "./visit-field";

const value = defineModel<number>({ required: true });
const props = defineProps<{
  label: string; caption?: string; min: number; max: number; digits: number; step: number;
  unit?: string; disabled?: boolean; neutral?: number;
}>();
const fieldWidth = computed(() => visitFieldWidth(props.min, props.max, props.digits, props.unit));
</script>

<template>
  <div class="metric" :style="{ '--visit-field-width': fieldWidth }">
    <RangeSlider :model-value="Math.min(value, max)" @update:model-value="value = $event" :aria-label="label + ' slider'" :min="min" :max="max" :neutral="neutral"
      :step="step" :max-fraction-digits="digits" :disabled="disabled" tick-marks="major">
      <span>{{ caption ?? label }}</span>
    </RangeSlider>
    <UiNumberField v-model="value" show-out-of-range :label="label" :min="min" :max="max" :step="step" :digits="digits"
      :disabled="disabled" :unit="unit" />
  </div>
</template>

<style scoped>
.metric { display: grid; min-width: 0; grid-template-columns: minmax(0, 1fr) var(--visit-field-width); gap: 5px;
  --range-slider-height: 22px; --range-slider-hit: 1px; --range-slider-inline-padding: 6px; }
.metric .number { font-size: 12px; }
.metric :deep(.well) { padding-inline: 4px; gap: 3px; }
</style>
