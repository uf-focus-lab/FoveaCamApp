<script setup lang="ts" generic="Value extends string">
import { computed, ref } from 'vue';
import UiIcon from './UiIcon.vue';

const model = defineModel<Value | null>({ required: true });
const props = defineProps<{
  label: string;
  options: readonly { value: Value; label: string; icon?: string; iconOnly?: boolean; title?: string; disabled?: boolean; popoverTarget?: string }[];
  allowEmpty?: boolean;
  /** As wide as its row. */
  wide?: boolean;
  /** Chosen, and not in effect. */
  pending?: boolean;
}>();

const group = ref<HTMLDivElement>();
const lastFocused = ref<Value>();
const enabled = computed(() => props.options.filter(option => !option.disabled));
const tabValue = computed(() => {
  const preferred = model.value ?? (props.allowEmpty ? lastFocused.value : undefined);
  return enabled.value.find(option => option.value === preferred)?.value ?? enabled.value[0]?.value;
});

function choose(value: Value) {
  model.value = props.allowEmpty && model.value === value ? null : value;
}

function move(event: KeyboardEvent, value: Value) {
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
  if (!keys.includes(event.key) || !enabled.value.length) return;
  event.preventDefault();
  const count = enabled.value.length;
  const index = enabled.value.findIndex(option => option.value === value);
  const direction = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : (index + direction + count) % count;
  model.value = enabled.value[next].value;
  group.value?.querySelectorAll<HTMLButtonElement>('button:enabled')[next]?.focus();
}
</script>

<template>
  <div ref="group" class="ui-segmented" :class="{ 'is-wide': wide, 'is-pending': pending }" :role="allowEmpty ? 'group' : 'radiogroup'" :aria-label="label">
    <button v-for="option in options" :key="option.value" type="button" :role="allowEmpty ? undefined : 'radio'"
      class="ui-control" :class="{ 'is-selected': option.value === model }" :disabled="option.disabled"
      :aria-checked="allowEmpty ? undefined : option.value === model"
      :aria-pressed="allowEmpty ? option.value === model : undefined"
      :aria-label="option.label" :title="option.title ?? (option.iconOnly ? option.label : undefined)"
      :popovertarget="option.popoverTarget"
      :tabindex="option.value === tabValue ? 0 : -1"
      @click="choose(option.value)" @focus="lastFocused = option.value" @keydown="move($event, option.value)">
      <slot name="option" :option="option">
        <UiIcon v-if="option.icon" :name="option.icon" />
        <span v-if="!option.iconOnly">{{ option.label }}</span>
      </slot>
    </button>
  </div>
</template>
