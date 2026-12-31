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
import UiSelect from "@src/ui/UiSelect.vue";

const { parameter: p } = defineProps<{ parameter: Parameter }>();
</script>

<template>
  <div class="parameter">
    <span class="name">{{ p.label }}</span>
    <span class="choice"><UiSelect v-model="p.mode.model.value" :label="`${p.label} mode`" :options="p.mode.options" :title="p.mode.title" /></span>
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
  </div>
</template>

<style scoped>
/* The slider goes below where it would be shorter than a slider may be; both end where the picture does. */
.parameter { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--sp-2) var(--sp-4); }
.name { flex: 0 0 var(--w-label); color: var(--text-muted); font-size: var(--fs-label); white-space: nowrap; }
.choice { flex: none; margin-inline-end: auto; display: grid; inline-size: var(--w-select); }
.parameter > :not(.name, .choice) { flex: 1 1 var(--w-slider-min); min-inline-size: var(--w-slider-min); }
</style>
