<script setup lang="ts">
import { computed } from 'vue';
import { isAngleUnit, otherAngleUnit } from './angle-units';

const props = defineProps<{
  unit?: string;
  swappable?: boolean;
  unavailable?: boolean;
}>();
const emit = defineEmits<{ swap: [] }>();
const alternate = computed(() => props.swappable && isAngleUnit(props.unit)
  ? otherAngleUnit(props.unit)
  : undefined);
</script>

<template>
  <button v-if="alternate" class="unit" type="button"
    :aria-label="`Unit: ${unit}. Convert to ${alternate}`" :title="`Convert to ${alternate}`"
    :disabled="unavailable" @mousedown.prevent @click="emit('swap')">{{ unit }}</button>
  <span v-else-if="unit" class="unit">{{ unit }}</span>
</template>

<style scoped>
.unit {
  flex: none;
  color: var(--ui-muted);
  font-size: 11px;
  white-space: nowrap;
}
button.unit {
  appearance: none;
  background: transparent;
  border: 0;
  inline-size: calc(3ch + 8px);
  padding: 1px 3px;
  border-radius: 3px;
  text-align: center;
}
button.unit:not(:disabled):hover { background: var(--ui-hover); color: var(--ui-text); }
button.unit:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 1px; }
</style>
