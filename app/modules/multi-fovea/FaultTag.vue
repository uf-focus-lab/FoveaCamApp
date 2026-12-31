<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Why a target does not fly as edited: one word, filled in the red that no target has. -->
<script setup lang="ts">
import UiIcon from "@src/ui/UiIcon.vue";
import { targetFaultTitle } from "./fault-title";
import type { TargetRefusal } from "./planner/refusal";

defineProps<{ fault: TargetRefusal }>();
</script>

<template>
  <span class="fault-tag" :title="targetFaultTitle(fault)"><UiIcon name="error" :size="12" />{{ fault.fault }}</span>
</template>

<style scoped>
.fault-tag { display: inline-flex; align-items: center; gap: var(--sp-4); max-inline-size: 100%; box-sizing: border-box; overflow: hidden; padding-inline: var(--sp-4);
  border-radius: var(--radius); background: var(--danger); color: #fff; font: var(--fs-label)/var(--h-row) var(--font-mono); white-space: nowrap; }
</style>
