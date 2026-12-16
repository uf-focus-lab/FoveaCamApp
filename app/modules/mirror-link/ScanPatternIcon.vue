<script setup lang="ts">
import type { ScanMode } from "./contract";

defineProps<{ mode: ScanMode }>();
</script>

<template>
  <svg class="scan-pattern-icon" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true" focusable="false">
    <ellipse v-if="mode === 'ellipse'" cx="12" cy="12" rx="9" ry="6" />
    <path v-else-if="mode === 'triangle'" d="M3 12 7.5 6 16.5 18 21 12" />
    <path v-else d="M3 12 12 6 V18 L21 12" />
  </svg>
</template>

<style scoped>
.scan-pattern-icon {
  display: block;
  inline-size: 16px;
  block-size: 16px;
}
</style>
