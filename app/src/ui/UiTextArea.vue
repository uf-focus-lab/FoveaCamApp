<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- As high as what stands beside it in a panel, and scrolls. -->
<script setup lang="ts">
const model = defineModel<string>({ required: true });
defineProps<{ label: string; invalid?: boolean }>();
</script>

<template>
  <textarea v-model="model" class="ui-textarea" :class="{ invalid }" :aria-label="label" :aria-invalid="invalid || undefined"></textarea>
</template>

<style scoped>
.ui-textarea {
  display: block;
  flex: 1 1 0;
  box-sizing: border-box;
  inline-size: 100%;
  min-block-size: 0;
  padding: var(--sp-4);
  color: inherit;
  font: var(--fs-body)/var(--h-row) var(--font-mono);
  background: none;
  border: 1px solid var(--ui-border, var(--border));
  border-radius: var(--radius);
  resize: none;
}
.ui-textarea:focus { outline: 2px solid var(--accent-bright); }
.ui-textarea.invalid { outline: 2px solid var(--danger-text); }
.ui-textarea.invalid:focus { outline-color: var(--warn); }
</style>
