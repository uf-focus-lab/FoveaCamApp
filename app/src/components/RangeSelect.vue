<script setup lang="ts">
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
const props = defineProps({
  modelValue: {
    type: Number,
    required: true,
  },
  count: {
    type: Number,
    default: Infinity,
  },
});
const emit = defineEmits(["update:modelValue"]);
function update(value: number) {
  const { count } = props;
  value %= props.count || Infinity;
  while (value < 0) {
    if (count === Infinity || count <= 0) break;
    value += props.count;
  }
  emit("update:modelValue", Math.max(0, value));
}
function onKey(event: KeyboardEvent) {
  const editing = event.target instanceof HTMLInputElement;
  const step = { ArrowUp: -1, ArrowDown: 1, ...(editing ? {} : { ArrowLeft: -1, ArrowRight: 1 }) }[event.key];
  if (step === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  update(props.modelValue + step);
}
</script>
<template>
  <div class="range-select ui-small" @keydown.capture="onKey">
    <UiButton icon="chevron-left" variant="quiet" title="Previous" aria-label="Previous" @click="update(modelValue - 1)" />
    <UiNumberField class="index" :model-value="modelValue + 1" label="Index" :min="1" :max="Math.max(1, count)" :step="1" :digits="0" bounded @update:model-value="update($event - 1)" />
    <span>/ {{ count }}</span>
    <UiButton icon="chevron-right" variant="quiet" title="Next" aria-label="Next" @click="update(modelValue + 1)" />
  </div>
</template>

<style scoped>
.range-select { display: inline-flex; align-items: center; gap: var(--sp-4); font-size: var(--fs-label); }
.index { inline-size: var(--w-short); }
</style>
