<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- The band under the title bar of a window whose first row is no picture's caption: one height, a line below. -->
<script setup lang="ts">
withDefaults(defineProps<{ as?: "header" | "nav" | "div"; /** Two rows where the window is too narrow for one. */ wrap?: boolean }>(), { as: "header" });
</script>

<template>
  <component :is="as" class="ui-page-bar" :class="{ wrap }"><slot /></component>
</template>

<style scoped>
.ui-page-bar {
  flex: none;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: var(--sp-8);
  min-inline-size: 0;
  min-block-size: var(--h-page-bar);
  padding: var(--sp-4) var(--sp-8) calc(var(--sp-4) - 1px);
  border-block-end: 1px solid var(--border);
}
.wrap { flex-wrap: wrap; row-gap: var(--sp-4); }
</style>
