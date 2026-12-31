<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Whether an edit of one side sets the other too. It stands in the line between the two columns,
     at the middle of the rows it links; `label` names the sides only where there are no columns. -->
<script setup lang="ts">
import UiButton from "./UiButton.vue";

const linked = defineModel<boolean>({ required: true });
defineProps<{
  /** What it links, as its name: "Link gain and display". */
  name: string;
  /** What a press or an edit does now. */
  title: string;
  label?: string;
  disabled?: boolean;
  pending?: boolean;
}>();
</script>

<template>
  <span class="ui-link-toggle">
    <UiButton :pressed="linked" :icon="linked ? 'link' : 'unlink'" :aria-label="name" :title="title"
      :disabled="disabled" :pending="pending" @click="linked = !linked" />
    <span v-if="label" class="label" :title="title">{{ label }}</span>
  </span>
</template>

<style scoped>
.ui-link-toggle { display: inline-flex; align-items: center; gap: var(--sp-4); flex: none; }
.label { color: var(--text-muted); font-size: var(--fs-label); white-space: nowrap; }
</style>
