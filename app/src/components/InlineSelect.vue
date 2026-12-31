<script setup lang="ts" generic="T extends string | number">
// An inline, text-styled <select>: the text and the chevron of a menu. The native picker
// still opens on click. Pass <option> children through the default slot, e.g.:
//   <InlineSelect v-model="view" label="View">
//     <option value="sliced">Sliced</option>
//   </InlineSelect>
import { ref } from "vue";
import UiIcon from "@src/ui/UiIcon.vue";

defineProps<{ label: string }>();
const model = defineModel<T>();
const select = ref<HTMLSelectElement>();

// Make the whole span interactive: a click anywhere opens the native picker.
// Clicks landing directly on the <select> are left to its native behavior to
// avoid double-toggling.
function open(e: MouseEvent) {
  if (e.target === select.value) return;
  try {
    select.value?.showPicker();
  } catch {
    select.value?.focus();
  }
}
</script>

<template>
  <span class="inline-select" @click="open">
    <select ref="select" v-model="model" :aria-label="label" :title="label">
      <slot />
    </select>
    <UiIcon class="affordance" name="chevron-down" :size="12" />
  </span>
</template>

<style scoped lang="scss">
.inline-select {
  display: inline-flex;
  min-inline-size: 0; // its widest option gives way to the marks beside it
  align-items: center;
  cursor: pointer;
  padding: 0 var(--sp-4);
  border-radius: var(--radius);
  transition: background-color 0.1s ease;

  &:hover {
    background-color: color-mix(in srgb, currentColor 20%, transparent);
  }

  .affordance {
    pointer-events: none;
    margin-inline-start: var(--sp-4);
    opacity: 0.6;
    transition: opacity 0.1s ease;
  }

  &:has(:focus-visible) { outline: 2px solid var(--accent-bright); outline-offset: -2px; }

  &:hover .affordance {
    opacity: 1;
  }

  select {
    appearance: none;
    -webkit-appearance: none;
    background: none;
    border: none;
    outline: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
    padding: 0;
    margin: 0;
    text-align: left;
    // Sized to the selected option's text so it reads as inline text.
    width: auto;
    min-inline-size: 0;
  }
}
</style>
