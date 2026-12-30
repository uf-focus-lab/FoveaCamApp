<script lang="ts">
import type { WritableComputedRef } from "vue";

export type ModeOption = { value: string | boolean | undefined; label: string };
/** One camera parameter: who sets it, and its value. */
export type Parameter = {
  key: string;
  label: string;
  available: () => boolean;
  mode: { model: WritableComputedRef<any>; options: ModeOption[]; title: string };
  manual: () => boolean;
  slider: WritableComputedRef<number>;
  min: () => number;
  max: () => number;
  step: number;
  detents: () => number[] | undefined;
  readout: () => string;
  /** Units the click-to-type input accepts (= the readout's units). */
  editUnits: string;
  editValue: () => number;
  commit: (value: number) => void;
};
</script>

<script setup lang="ts">
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiRow from "@src/ui/UiRow.vue";
import UiSelect from "@src/ui/UiSelect.vue";

const { parameter: p } = defineProps<{ parameter: Parameter }>();
</script>

<template>
  <UiRow :label="p.label">
    <template #mode>
      <UiSelect v-model="p.mode.model.value" :label="`${p.label} mode`" :options="p.mode.options" :title="p.mode.title" />
    </template>
    <RangeSlider
      v-model="p.slider.value"
      :min="p.min()"
      :max="p.max()"
      :step="p.step"
      :detents="p.detents()"
      :disabled="!p.manual()"
      :aria-label="p.label"
      :entry="{ readout: p.readout(), value: p.editValue(), units: p.editUnits, commit: p.commit }"
    />
  </UiRow>
</template>
