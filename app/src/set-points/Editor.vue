<script setup lang="ts">
import SetPoints from "@src/set-points";
import { computed } from "vue";
const props = defineProps<{
  points: SetPoints;
}>();
const error = computed(() =>
  props.points.output instanceof Error ? props.points.output : null,
);
</script>

<template>
  <textarea v-model="points.raw" :class="{ error }" rows="7" aria-label="Set points, one a line"></textarea>
</template>

<style scoped>
textarea {
  display: block;
  flex: auto;
  box-sizing: border-box;
  inline-size: 100%;
  padding: var(--sp-4);
  color: inherit;
  font: var(--fs-body)/var(--h-row) var(--font-mono);
  background: none;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  resize: none;
}
textarea:focus { outline: 2px solid var(--accent-bright); }
textarea.error { outline: 2px solid var(--danger-text); }
textarea.error:focus { outline-color: var(--warn); }
</style>
