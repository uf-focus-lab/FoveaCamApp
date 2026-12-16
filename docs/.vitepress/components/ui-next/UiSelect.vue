<script setup>
import UiIcon from '../../../../app/src/ui/UiIcon.vue'

defineOptions({ inheritAttrs: false })

const model = defineModel({ type: String, required: true })

defineProps({
  options: { type: Array, required: true },
  placeholder: String,
  disabled: Boolean,
})
</script>

<template>
  <span class="select-wrap" :class="{ 'is-disabled': disabled }">
    <select v-bind="$attrs" v-model="model" :disabled="disabled">
      <option v-if="placeholder" value="" disabled>{{ placeholder }}</option>
      <option v-for="option in options" :key="option.value" :value="option.value"
        :disabled="option.disabled">
        {{ option.label }}
      </option>
    </select>
    <UiIcon class="select-chevron" name="chevron-down" />
  </span>
</template>

<style scoped>
.select-wrap {
  display: inline-grid;
  width: fit-content;
  max-width: 100%;
  position: relative;
  line-height: var(--ui-control-line-height);
}
.select-wrap select {
  appearance: none;
  box-sizing: border-box;
  min-width: 0;
  height: var(--ui-control-height);
  padding-block: 0;
  padding-inline: 7px 27px;
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius);
  background: var(--ui-surface);
  text-overflow: ellipsis;
}
.select-wrap select:enabled:hover { background: var(--ui-hover); }
.select-wrap.is-disabled { opacity: .48; }
.select-chevron {
  position: absolute;
  inset-inline-end: 7px;
  top: 50%;
  transform: translateY(-50%);
  pointer-events: none;
}
</style>
