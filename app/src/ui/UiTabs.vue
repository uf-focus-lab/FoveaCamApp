<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- The sections of a window. What stands in the slot follows a tab's label. -->
<script setup lang="ts" generic="Value extends string">
const model = defineModel<Value>({ required: true });
defineProps<{ label: string; options: readonly { value: Value; label: string }[] }>();
</script>

<template>
  <div class="ui-tabs" role="tablist" :aria-label="label">
    <button v-for="option in options" :key="option.value" type="button" role="tab" :aria-selected="model === option.value"
      @click="model = option.value">{{ option.label }}<slot :value="option.value" /></button>
  </div>
</template>

<style scoped>
.ui-tabs { flex: none; display: flex; padding-inline: var(--sp-4); border-block-end: 1px solid var(--border); }
button {
  block-size: var(--h-control);
  margin: 0 0 -1px;
  padding: 0 var(--sp-8);
  border: 0;
  border-block-end: 2px solid transparent;
  background: none;
  color: var(--text-muted);
  font: inherit;
  cursor: pointer;
}
button:hover, button[aria-selected="true"] { color: var(--text); }
button[aria-selected="true"] { border-color: var(--accent-bright); }
button:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: -2px; }
</style>
