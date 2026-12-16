<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
withDefaults(defineProps<{ heading?: string; reason?: string }>(), { heading: "No Detection" });
</script>

<template>
  <div class="no-detection">
    <strong>{{ heading }}</strong>
    <span v-if="reason">{{ reason }}</span>
  </div>
</template>

<style scoped>
.no-detection {
  box-sizing: border-box;
  display: grid;
  place-content: center;
  gap: .35em;
  padding: .5em;
  color: var(--text-muted);
  font-size: .75em;
  text-align: center;
}
</style>
