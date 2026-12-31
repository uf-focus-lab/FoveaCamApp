<script setup lang="ts">
import { titleWhileCut } from "./cut-title";

defineProps<{ label: string; /** A read-out on the pitch of controls, which stand beside or around it. */ aligned?: boolean; /** Several rows side by side: the label takes no lane. */ inline?: boolean; /** A click on the label presses or focuses the control. */ press?: boolean }>();
</script>

<!-- Lanes from the left: label, mode, control, value. Without a control it is a read-out, and lower. -->
<template>
  <component :is="press ? 'label' : 'div'" class="ui-row" :class="{ 'ui-row--readout': !$slots.default, 'ui-row--aligned': aligned, 'ui-row--inline': inline }">
    <span class="ui-row-label"><span class="ui-row-words"><span class="ui-row-name" @pointerenter="titleWhileCut">{{ label }}</span><slot name="mark" /></span></span>
    <div v-if="$slots.mode" class="ui-row-mode"><slot name="mode" /></div>
    <div v-if="$slots.default" class="ui-row-control"><slot /></div>
    <span v-if="$slots.value" class="ui-row-value" @pointerenter="titleWhileCut"><slot name="value" /></span>
  </component>
</template>

<style scoped>
.ui-row {
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  min-inline-size: 0;
  max-inline-size: var(--row-max, calc(var(--w-label) + var(--w-select) + var(--w-slider) + 2 * var(--sp-4)));
  block-size: var(--h-control);
}
/* With the gap of its group one pitch of 18. */
.ui-row--readout:not(.ui-row--aligned) { block-size: var(--readout-row, calc(var(--h-row) - var(--sp-2))); }
/* As wide as its lane or its words, and the first to give way in a narrow column. */
.ui-row-label {
  flex: 0 1 auto;
  min-inline-size: 0;
  overflow: clip;
  color: var(--text-muted);
  font-size: var(--fs-label);
  white-space: nowrap;
}
.ui-row-label::after { content: ""; display: block; inline-size: var(--w-label); }
.ui-row--inline .ui-row-label::after { content: none; }
.ui-row-words { display: flex; align-items: center; gap: var(--sp-4); }
.ui-row-name { overflow: hidden; text-overflow: ellipsis; }
.ui-row-mode { flex: none; display: grid; inline-size: var(--w-select); }
.ui-row-control {
  flex: 1;
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  min-inline-size: min-content;
}
.ui-row-control :slotted(.ui-select) { inline-size: var(--w-choice); }
.ui-row-control :slotted(.ui-number) { flex: 0 1 var(--ui-number-width); }
.ui-row-value {
  flex: none;
  color: var(--text);
  font-size: var(--fs-body);
  font-variant-numeric: tabular-nums;
}
.ui-row--readout .ui-row-value { flex: 0 1000 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
