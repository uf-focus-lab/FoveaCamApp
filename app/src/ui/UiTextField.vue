<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- One line of text, taken on Enter and on leaving the field, or with `live` as it is typed. -->
<script setup lang="ts">
const model = defineModel<string>({ required: true });
defineProps<{ label: string; placeholder?: string; invalid?: boolean; disabled?: boolean; live?: boolean }>();
</script>

<template>
  <input type="text" class="ui-textfield" :class="{ invalid }" :value="model" :aria-label="label" :aria-invalid="invalid || undefined"
    :placeholder="placeholder" :disabled="disabled" spellcheck="false"
    @input="live && (model = ($event.target as HTMLInputElement).value)"
    @change="model = ($event.target as HTMLInputElement).value" />
</template>

<style scoped>
.ui-textfield {
  box-sizing: border-box;
  min-inline-size: 0;
  inline-size: 100%;
  max-inline-size: calc(2 * var(--w-slider));
  block-size: var(--ui-control-height, var(--h-control));
  padding: 0 var(--sp-6);
  border: 1px solid var(--ui-border, var(--border));
  border-radius: var(--radius);
  background: var(--ui-bg, var(--bg-app));
  color: inherit;
  font: inherit;
}
.ui-textfield:focus { outline: 2px solid var(--ui-focus, var(--accent-bright)); }
.ui-textfield.invalid { border-color: var(--danger-text); }
.ui-textfield.invalid:focus { outline-color: var(--danger-text); }
.ui-textfield:disabled { opacity: .55; }
</style>
