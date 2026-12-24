<script setup lang="ts">
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import {
  faArrowLeft as LArrow,
  faArrowRight as RArrow,
} from "@fortawesome/free-solid-svg-icons";
const props = defineProps({
  modelValue: {
    type: Number,
    required: true,
  },
  count: {
    type: Number,
    default: Infinity,
  },
});
const emit = defineEmits(["update:modelValue"]);
function update(value: number) {
  const { count } = props;
  value %= props.count || Infinity;
  while (value < 0) {
    if (count === Infinity || count <= 0) break;
    value += props.count;
  }
  emit("update:modelValue", Math.max(0, value));
}
function onKey(event: KeyboardEvent) {
  const editing = event.target instanceof HTMLInputElement;
  const step = { ArrowUp: -1, ArrowDown: 1, ...(editing ? {} : { ArrowLeft: -1, ArrowRight: 1 }) }[event.key];
  if (step === undefined) return;
  event.preventDefault();
  update(props.modelValue + step);
}
function commit(event: Event) {
  const input = event.target as HTMLInputElement;
  const value = Number.parseInt(input.value, 10);
  if (Number.isFinite(value)) update(value - 1);
  input.value = String(props.modelValue + 1);
}
</script>
<template>
  <div class="range-select" @keydown="onKey">
    <button type="button" class="arrow" title="Previous" aria-label="Previous" @click="update(modelValue - 1)">
      <Icon :icon="LArrow" />
    </button>
    <span class="label"><input :value="modelValue + 1" inputmode="numeric" aria-label="Index"
      @change="commit" @keydown.enter="commit" /> / {{ count }}</span>
    <button type="button" class="arrow" title="Next" aria-label="Next" @click="update(modelValue + 1)">
      <Icon :icon="RArrow" />
    </button>
  </div>
</template>

<style lang="scss" scoped>
.range-select {
  display: inline-flex;
  align-items: center;
  .arrow {
    background: none;
    border: none;
    color: currentColor;
    padding: 0.25em;
    cursor: pointer;
    &:hover {
      filter: brightness(1.2);
    }
    &:active {
      filter: brightness(0.8);
    }
  }
  .label {
    margin: 0 0.5em;
    font-size: 0.9em;
    input {
      width: 3ch;
      text-align: center;
      font-size: inherit;
      font-family: inherit;
      color: currentColor;
      background: none;
      border: 1px solid currentColor;
      border-radius: 4px;
      padding: 0.1em;
      &:focus {
        outline: 2px solid var(--theme, var(--accent));
      }
    }
  }
}
</style>
