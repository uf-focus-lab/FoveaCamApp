<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Controller records waiting for the mirror drivers to disable. -->
<script setup lang="ts">
import { pendingTitle } from "./controller-status";

defineProps<{ count: number }>();
</script>

<template>
  <span class="pending-writes" :class="{ hidden: !count }" :title="count ? pendingTitle(count) : undefined"
    :aria-hidden="!count || undefined">
    <span class="mark"></span>{{ count }}
  </span>
</template>

<style scoped>
.pending-writes {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-4);
  min-inline-size: 3ch;
  font-size: var(--fs-label);
  font-weight: var(--fw-text);
  color: var(--warn);
  font-variant-numeric: tabular-nums;
}
.hidden { visibility: hidden; }
.mark {
  inline-size: 7px;
  block-size: 7px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
</style>
