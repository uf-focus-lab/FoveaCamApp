<!-- What stands in the middle of an area that has nothing to show: a glyph and two or three words. -->
<script setup lang="ts">
import UiIcon from "./UiIcon.vue";

defineProps<{ icon: string }>();
</script>

<template>
  <div class="ui-empty" role="status"><UiIcon :name="icon" :size="24" /><span><slot /></span></div>
</template>

<style scoped>
.ui-empty { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: var(--sp-8); color: var(--text-muted); font-size: var(--fs-label); pointer-events: none; }
</style>
