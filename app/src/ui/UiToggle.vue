<script setup lang="ts">
const model = defineModel<boolean>({ required: true });

defineProps<{
  label: string;
  disabled?: boolean;
}>();
</script>

<template>
  <button type="button" class="ui-control ui-toggle" role="switch" :aria-label="label" :title="label"
    :aria-checked="model" :disabled="disabled" @click="model = !model">
    <span class="ui-toggle-track" aria-hidden="true"><span></span></span>
  </button>
</template>
