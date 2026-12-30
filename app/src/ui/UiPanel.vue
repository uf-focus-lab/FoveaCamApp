<script setup lang="ts">
defineProps<{ title?: string; /** What the title says when hovered. */ hint?: string; /** Closed below by a line, instead of a gap to the next panel. */ line?: boolean }>();
</script>

<template>
  <section class="ui-panel" :class="{ 'ui-panel--line': line }">
    <header v-if="title || $slots.head" class="ui-panel-head">
      <h3 v-if="title" :title="hint">{{ title }}</h3>
      <slot name="head" />
    </header>
    <slot />
  </section>
</template>

<style scoped>
.ui-panel {
  display: flex;
  flex-direction: column;
  gap: var(--sp-2);
  min-inline-size: 0;
  padding: var(--sp-8);
}
.ui-panel--line { border-block-end: 1px solid var(--border); }
.ui-panel-head {
  --ui-control-height: var(--h-caption);
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--sp-8);
  block-size: var(--panel-head, var(--h-caption));
}
h3 { margin: 0; font-size: var(--fs-title); font-weight: 600; white-space: nowrap; }
</style>
