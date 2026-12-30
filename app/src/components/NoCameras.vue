<!-- What an app shows in place of its cameras when none is connected. -->
<script setup lang="ts">
import UiButton from "@src/ui/UiButton.vue";
import "@src/ui/native-controls.css";

defineProps<{ disabled?: boolean }>();
defineEmits<{ refresh: [] }>();
</script>

<template>
  <section class="empty-state native-controls ui-controls" :class="{ disabled }" role="status">
    <h2>No cameras connected</h2>
    <UiButton icon="refresh" :disabled="disabled" title="Look for cameras again" @click="$emit('refresh')">Refresh cameras</UiButton>
  </section>
</template>

<style scoped>
.empty-state { display: grid; justify-items: center; gap: var(--sp-8); margin: var(--sp-8); padding: var(--sp-12); border: 1px solid var(--border); }
.disabled { visibility: hidden; }
h2 { margin: 0; font-size: var(--fs-title); }
</style>
