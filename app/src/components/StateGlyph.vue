<script setup lang="ts">
import UiIcon from "@src/ui/UiIcon.vue";
import { STATUS_ICON, STATUS_TONE, type Status } from "@src/ui/status";

defineProps<{ state: Status; title?: string }>();
</script>

<template>
  <span class="state-glyph" :class="state" :style="{ color: STATUS_TONE[state] }" :title="title"
    role="img" :aria-label="title ?? state">
    <UiIcon v-if="STATUS_ICON[state]" :name="STATUS_ICON[state]!" />
    <span v-else class="mark" aria-hidden="true"></span>
  </span>
</template>

<style scoped>
.state-glyph { display: inline-grid; place-items: center; inline-size: 14px; block-size: 14px; flex: none; }
.mark { inline-size: 8px; block-size: 8px; border-radius: 50%; border: 1.5px solid currentColor; box-sizing: border-box; }
.pending .mark { border-right-color: transparent; animation: spin .7s linear infinite; inline-size: 11px; block-size: 11px; }
@keyframes spin { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { .pending .mark { animation: none; } }
</style>
