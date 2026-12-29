<script setup lang="ts">
import { computed, getCurrentInstance } from 'vue';
import UiPosView, { type Position } from '../ui/UiPosView.vue';

export type Pos = Position;

withDefaults(defineProps<{ pos: Pos | null; lim?: number; color?: string; unit?: string; ariaLabel?: string; disabled?: boolean;
  /** Off: a drag alone steers. */ keyboard?: boolean }>(), { keyboard: true });
const emit = defineEmits<{ select: [Pos | null] }>();
const instance = getCurrentInstance();
const interactive = computed(() => !!instance?.vnode.props?.onSelect);

function select(pos: Pos, input?: 'keyboard') {
  emit('select', pos);
  if (input === 'keyboard') emit('select', null);
}
</script>

<template>
  <div class="position-pad-slot">
    <UiPosView v-if="pos" :pos="pos" :lim="lim" :color="color" :unit="unit" :label="ariaLabel"
      :interactive="interactive" :keyboard="keyboard" :disabled="disabled" @move="select" @end="emit('select', null)">
      <slot />
      <template #top><slot name="top" /></template>
    </UiPosView>
  </div>
</template>

<style scoped>
.position-pad-slot { inline-size: 100%; aspect-ratio: 1; }
</style>
