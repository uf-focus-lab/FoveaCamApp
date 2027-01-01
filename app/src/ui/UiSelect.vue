<script setup lang="ts" generic="Value extends string | number | boolean | undefined">
import { computed } from 'vue';
import UiIcon from './UiIcon.vue';

const model = defineModel<Value>({ required: true });
const props = defineProps<{
  label: string;
  options: readonly { value: Value; label: string; title?: string; disabled?: boolean }[];
  disabled?: boolean;
}>();
/** Names of things run longer than the words of a choice: the widest option sets the limit, between one and two sliders. */
const longest = computed(() => Math.max(0, ...props.options.map(({ label }) => label.length)));
</script>

<!-- A native select in the look of the other fields: its keys and its list are the system's. -->
<template>
  <span class="ui-select" :style="{ '--longest': `${longest}ch` }">
    <select v-model="model" class="ui-control" :aria-label="label" :disabled="disabled">
      <option v-for="option in options" :key="String(option.value)" :value="option.value"
        :title="option.title" :disabled="option.disabled">{{ option.label }}</option>
    </select>
    <UiIcon class="arrow" name="chevron-down" :size="12" />
  </span>
</template>

<style scoped>
.ui-select { position: relative; display: inline-flex; min-inline-size: 0; max-inline-size: min(100%, clamp(var(--w-slider), var(--longest) + var(--h-control) + 2 * var(--sp-8), 2 * var(--w-slider))); }
.ui-select > .ui-control {
  inline-size: 100%;
  min-inline-size: 0;
  max-block-size: 100%;
  padding-inline: var(--sp-6) calc(var(--sp-12) + var(--sp-4) + var(--sp-6));
  border-color: var(--ui-border);
  background: var(--ui-bg);
  text-align: start;
  text-overflow: ellipsis;
}
.ui-select > .ui-control:not(:disabled):hover { background: var(--ui-hover); }
.arrow {
  position: absolute;
  inset-block: 0;
  inset-inline-end: var(--sp-6);
  margin-block: auto;
  color: var(--ui-muted);
  pointer-events: none;
}
.ui-select > .ui-control:disabled + .arrow { opacity: .48; }
</style>
