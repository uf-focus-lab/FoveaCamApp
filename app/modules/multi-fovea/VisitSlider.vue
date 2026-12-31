<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import { parseSliderEntry, type SliderEntry } from "@src/ui/slider-step";

const value = defineModel<number>({ required: true });
const props = defineProps<{
  label: string; caption?: string; min: number; max: number; digits: number; step: number;
  unit?: string; disabled?: boolean; neutral?: number;
  /** Nothing to show: its place stays. */ empty?: boolean;
}>();
/** A value outside the range is shown as it is, and marked. */
const outside = computed(() => !props.empty && (value.value < props.min || value.value > props.max));
const range = computed(() => [`${props.min.toFixed(props.digits)}–${props.max.toFixed(props.digits)}`, props.unit].filter(Boolean).join(" "));
const entry = computed<SliderEntry>(() => ({
  readout: props.empty ? "–" : [value.value.toFixed(props.digits), props.unit].filter(Boolean).join(" "),
  value: value.value,
  units: props.unit ?? props.label,
  trackUnits: true,
  refuse: (typed) => typed < props.min || typed > props.max ? `Use ${range.value}` : undefined,
  commit: (typed) => { value.value = parseSliderEntry(String(typed), props.min, props.max, props.digits)!; },
}));
</script>

<template>
  <div class="metric" :class="{ outside }">
    <RangeSlider :model-value="Math.min(Math.max(value, min), max)" @update:model-value="value = $event" :aria-label="label" :label="caption ?? label" :min="min" :max="max" :neutral="neutral"
      :step="step" :max-fraction-digits="digits" :disabled="disabled || empty" :entry="entry" tick-marks="major" />
    <StateGlyph v-if="outside" class="mark" state="warning" :size="12" :title="`Outside ${range}`" />
  </div>
</template>

<style scoped>
.metric { position: relative; min-width: 0; }
.mark { position: absolute; inset-block: 0; inset-inline-start: 50%; margin-block: auto; }
.outside { color: var(--danger-text); }
</style>
