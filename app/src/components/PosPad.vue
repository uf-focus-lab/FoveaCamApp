<script setup lang="ts">
import { computed, getCurrentInstance } from 'vue';
import UiPosView, { type Position } from '../ui/UiPosView.vue';

export type Pos = Position;

defineProps<{ pos: Pos | null; lim?: number; color?: string; unit?: string; digits?: number; step?: number; ariaLabel?: string; disabled?: boolean }>();
const emit = defineEmits<{ select: [Pos | null] }>();
const instance = getCurrentInstance();
const interactive = computed(() => !!instance?.vnode.props?.onSelect);
</script>

<template>
  <div class="position-pad-slot">
    <UiPosView :pos="pos" :lim="lim" :color="color" :unit="unit" :digits="digits" :step="step" :label="ariaLabel"
      :interactive="interactive" :disabled="disabled" @move="emit('select', $event)" @end="emit('select', null)">
      <slot />
      <template #top><slot name="top" /></template>
    </UiPosView>
  </div>
</template>

<style scoped>
.position-pad-slot { inline-size: 100%; aspect-ratio: 1; }
</style>
