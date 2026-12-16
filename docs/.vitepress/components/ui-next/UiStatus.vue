<script>
const states = {
  current: { icon: 'check', label: 'Up to date' },
  dirty: { icon: 'info', label: 'Unsaved changes' },
  pending: { label: 'Saving…' },
  error: { icon: 'warning', label: 'Save failed' },
}
</script>

<script setup>
import { computed } from 'vue'
import UiIcon from '../../../../app/src/ui/UiIcon.vue'

const props = defineProps({
  state: { type: String, required: true, validator: value => Object.hasOwn(states, value) },
})
const status = computed(() => states[props.state] ?? states.error)
</script>

<template>
  <span class="ui-status" :class="'ui-status--' + state" role="status" aria-atomic="true">
    <span class="status-icon">
      <span v-if="state === 'pending'" class="ui-spinner" aria-hidden="true"></span>
      <UiIcon v-else :name="status.icon" />
    </span>
    <span class="status-label"><slot>{{ status.label }}</slot></span>
    <span v-if="!$slots.default" class="status-capacity" aria-hidden="true">{{ states.dirty.label }}</span>
  </span>
</template>

<style scoped>
.ui-status {
  display: inline-grid;
  grid-template-columns: 14px minmax(0, 1fr);
  width: fit-content;
  max-width: 100%;
  block-size: var(--ui-control-height);
  align-items: center;
  gap: 5px;
  font-size: 12px;
  line-height: var(--ui-control-line-height);
}
.status-icon { display: grid; place-items: center; block-size: 14px; }
.status-label, .status-capacity { grid-area: 1 / 2; }
.status-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.status-capacity { visibility: hidden; white-space: nowrap; }
.ui-status--current { color: var(--ui-success); }
.ui-status--dirty { color: var(--ui-warning); }
.ui-status--pending { color: var(--ui-accent); }
.ui-status--error { color: var(--ui-danger); }
</style>
