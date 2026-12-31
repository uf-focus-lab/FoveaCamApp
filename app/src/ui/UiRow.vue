<script setup lang="ts">
import { titleWhileCut } from "./cut-title";

defineProps<{ label: string; /** A read-out on the pitch of controls: the same labels stand beside it with controls. */ aligned?: boolean; /** Several rows side by side: the label takes no lane. */ inline?: boolean }>();
</script>

<!-- Lanes from the left: label, mode, control, value. Without a control it is a read-out, and lower. -->
<template>
  <div class="ui-row" :class="{ 'ui-row--readout': !$slots.default, 'ui-row--aligned': aligned, 'ui-row--inline': inline }">
    <span class="ui-row-label">{{ label }}<slot name="mark" /></span>
    <div v-if="$slots.mode" class="ui-row-mode"><slot name="mode" /></div>
    <div v-if="$slots.default" class="ui-row-control"><slot /></div>
    <span v-if="$slots.value" class="ui-row-value" @pointerenter="titleWhileCut"><slot name="value" /></span>
  </div>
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
.ui-row--readout:not(.ui-row--aligned) { block-size: var(--readout-row, var(--h-row)); }
/* Its digits stand in one column, which ends with the control lane of the rows beside it. */
.ui-row--aligned { max-inline-size: calc(var(--w-label) + var(--sp-4) + var(--w-choice)); padding-inline-end: var(--sp-6); }
.ui-row--aligned .ui-row-value { margin-inline-start: auto; }
.ui-row-label {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--sp-4);
  min-inline-size: var(--w-label);
  color: var(--text-muted);
  font-size: var(--fs-label);
  white-space: nowrap;
}
.ui-row--inline .ui-row-label { min-inline-size: 0; }
.ui-row-mode { flex: none; display: grid; inline-size: var(--w-select); }
.ui-row-control {
  flex: 1;
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  min-inline-size: 0;
}
.ui-row-control :slotted(.ui-select) { inline-size: var(--w-choice); }
.ui-row-control :slotted(.ui-number) { flex: 0 1 var(--w-number); }
.ui-row-value {
  flex: none;
  font-variant-numeric: tabular-nums;
}
.ui-row--readout .ui-row-value { flex: 0 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
