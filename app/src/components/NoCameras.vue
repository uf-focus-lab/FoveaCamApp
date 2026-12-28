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
.empty-state { display: grid; justify-items: center; gap: 16px; padding: 48px 20px; border: 1px solid var(--tint-3); border-radius: 8px; }
.disabled { visibility: hidden; }
h2 { margin: 0; font-size: 1.1em; }
</style>
