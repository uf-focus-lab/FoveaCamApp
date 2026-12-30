<script setup lang="ts">
defineProps<{ label: string }>();
</script>

<!-- A label, its control and its value. Without a control it is a read-out, and lower.
     `--ui-row-label` on a parent gives the labels of its rows one width. -->
<template>
  <div class="ui-row" :class="{ 'ui-row--readout': !$slots.default }">
    <span class="ui-row-label">{{ label }}<slot name="mark" /></span>
    <div v-if="$slots.default" class="ui-row-control"><slot /></div>
    <span v-if="$slots.value" class="ui-row-value"><slot name="value" /></span>
  </div>
</template>

<style scoped>
.ui-row {
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  min-inline-size: 0;
  block-size: var(--h-control);
}
.ui-row--readout { block-size: var(--h-row); }
.ui-row-label {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--sp-4);
  inline-size: var(--ui-row-label, auto);
  color: var(--text-muted);
  font-size: var(--fs-label);
  white-space: nowrap;
}
.ui-row-control {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--sp-4);
  min-inline-size: 0;
}
.ui-row-value {
  flex: none;
  margin-inline-start: auto;
  font-variant-numeric: tabular-nums;
}
</style>
