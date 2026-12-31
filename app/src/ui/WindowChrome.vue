<script setup lang="ts">
defineProps<{
  title: string;
  subtitle?: string | null;
  homeButton?: boolean;
  native?: boolean;
  leftInset?: number;
}>();

defineEmits<{ 'back-to-home': [] }>();
</script>

<template>
  <div class="window-chrome" :class="{ 'native-chrome': native }">
    <div v-if="leftInset" class="drag-strip" :style="{ width: leftInset + 'px' }"></div>
    <div v-if="$slots.leading" class="chrome-controls"><slot name="leading" /></div>
    <button v-if="homeButton" class="window-title home-button" type="button" title="Back to Welcome"
      @click="$emit('back-to-home')">{{ title }}</button>
    <div v-else-if="title" class="window-title drag-label">{{ title }}</div>
    <template v-if="subtitle">
      <div class="connector drag-label">-</div>
      <div class="subtitle drag-label">{{ subtitle }}</div>
    </template>
    <div class="drag-strip fill"><slot name="notice" /></div>
    <div v-if="$slots.default" class="chrome-controls"><slot /></div>
    <div class="drag-strip margin"></div>
    <slot name="overlay" />
  </div>
</template>

<style scoped>
.window-chrome {
  display: flex;
  align-items: center;
  user-select: none;
  background: var(--bg-chrome);
  border-bottom: 1px solid var(--bg-app);
  box-sizing: border-box;
  overflow: visible;
  flex: none;
}
.window-title {
  color: var(--text);
  position: relative;
  padding: var(--sp-2) var(--sp-6);
  border-radius: var(--radius);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.home-button {
  -webkit-app-region: no-drag;
  font: inherit;
  background: transparent;
  border: 0;
}
.home-button:hover { cursor: pointer; background: var(--border); }
.home-button:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: -2px; }
.home-button:active { outline: 2px solid var(--accent); }
.drag-strip { height: 100%; flex: none; }
.fill { flex: 1 0 0; position: relative; }
.margin { width: 1ch; }
.connector { color: var(--text-faint); }
.subtitle { color: var(--text-strong); padding: 0 var(--sp-4); }
.connector, .subtitle { height: 100%; display: flex; align-items: center; }
.chrome-controls { display: flex; align-items: center; gap: var(--sp-6); height: 100%; }
.native-chrome :is(.drag-strip, .drag-label) { -webkit-app-region: drag; }
.native-chrome .chrome-controls { -webkit-app-region: no-drag; }
</style>
