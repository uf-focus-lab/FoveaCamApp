<script setup lang="ts">
import UiIcon from "@src/ui/UiIcon.vue";
import { STATUS_ICON, STATUS_TONE, type Status } from "@src/ui/status";

withDefaults(defineProps<{ state: Status; title?: string; size?: number; /** Instead of the state's own. */ icon?: string }>(), { size: 14 });
</script>

<template>
  <span class="state-glyph" :class="state" :style="{ color: STATUS_TONE[state], '--glyph-size': size + 'px' }" :title="title"
    role="img" :aria-label="title ?? state">
    <UiIcon v-if="icon ?? STATUS_ICON[state]" :name="(icon ?? STATUS_ICON[state])!" :size="size" />
    <span v-else class="mark" aria-hidden="true"></span>
  </span>
</template>

<style scoped>
.state-glyph { display: inline-grid; place-items: center; inline-size: var(--glyph-size); block-size: var(--glyph-size); flex: none; }
.mark { inline-size: calc(var(--glyph-size) * 4 / 7); block-size: calc(var(--glyph-size) * 4 / 7); border-radius: 50%; border: 1.5px solid currentColor; box-sizing: border-box; }
.state-glyph.pending .mark { border-right-color: transparent; animation: spin .7s linear infinite; inline-size: calc(var(--glyph-size) * 11 / 14); block-size: calc(var(--glyph-size) * 11 / 14); }
@keyframes spin { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { .state-glyph.pending .mark { animation: none; } }
</style>
