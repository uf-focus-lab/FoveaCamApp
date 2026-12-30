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
import { ref, type Directive } from "vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiRow from "@src/ui/UiRow.vue";
import UiSelect from "@src/ui/UiSelect.vue";

const { parameter: p } = defineProps<{ parameter: Parameter }>();

// Click-to-type readout: the input replaces the value in the same box.
// Enter/blur commit, Escape cancels.
const editing = ref(false);
const draft = ref("");
const vFocus: Directive<HTMLInputElement> = {
  mounted: (el) => {
    el.focus();
    el.select();
  },
};
function beginEdit() {
  if (!p.manual()) return;
  editing.value = true;
  draft.value = String(Number(p.editValue().toFixed(3)));
}
// Keyboard exits (Enter/Esc) hand focus back to the slider so arrow-key
// flow continues; a blur commit doesn't — the user deliberately left.
function refocusSlider(e?: Event) {
  (e?.target as HTMLElement | null)
    ?.closest<HTMLElement>(".parameter")
    ?.querySelector<HTMLElement>('[role="slider"]')
    ?.focus();
}
function commitEdit(e?: Event) {
  if (!editing.value) return;
  editing.value = false;
  const n = Number(draft.value);
  if (draft.value.trim() !== "" && Number.isFinite(n)) p.commit(n);
  refocusSlider(e);
}
function cancelEdit(e?: Event) {
  editing.value = false;
  refocusSlider(e);
}
</script>

<template>
  <UiRow class="parameter" :label="p.label">
    <UiSelect v-model="p.mode.model.value" class="mode" :label="`${p.label} mode`" :options="p.mode.options" :title="p.mode.title" />
    <RangeSlider
      v-model="p.slider.value"
      class="slider"
      :min="p.min()"
      :max="p.max()"
      :step="p.step"
      :detents="p.detents()"
      :disabled="!p.manual()"
      :aria-label="p.label"
      :aria-valuetext="p.readout()"
    />
    <template #value>
      <input
        v-if="editing"
        v-focus
        v-model="draft"
        class="value"
        :aria-label="`${p.label} exact value in ${p.editUnits}`"
        :title="`Exact value in ${p.editUnits}; Enter commits, Esc cancels`"
        @mousedown.stop
        @keydown.stop
        @keydown.enter="commitEdit($event)"
        @keydown.esc="cancelEdit($event)"
        @blur="commitEdit()"
      />
      <button
        v-else
        type="button"
        class="value"
        :disabled="!p.manual()"
        :aria-label="`Edit ${p.label} exact value, ${p.readout()}`"
        :title="p.manual() ? 'Click to type an exact value' : undefined"
        @keydown.stop
        @mousedown.stop
        @click="beginEdit()"
      >{{ p.readout() }}</button>
    </template>
  </UiRow>
</template>

<style scoped>
.mode { flex: none; inline-size: 100px; }
.slider { flex: 1; }
.value {
  display: block;
  box-sizing: border-box;
  inline-size: 84px;
  block-size: var(--h-control);
  padding: 0 var(--sp-4);
  border: 1px solid var(--tint-4);
  border-radius: var(--radius);
  background: var(--tint-1);
  color: inherit;
  font: inherit;
  text-align: right;
  white-space: nowrap;
  cursor: text;
}
.value:focus-visible { outline: 2px solid var(--accent-bright); }
.value:disabled { border-color: transparent; background: none; cursor: default; }
</style>
