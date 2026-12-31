<script setup lang="ts">
import UiIcon from './UiIcon.vue';

const props = withDefaults(defineProps<{
  /** `running`: a press stops what the primary one started. */
  variant?: 'default' | 'primary' | 'quiet' | 'danger' | 'running';
  pressed?: boolean;
  pending?: boolean;
  disabled?: boolean;
  icon?: string;
}>(), { variant: 'default', pressed: undefined });
const emit = defineEmits<{ click: [MouseEvent] }>();

function activate(event: MouseEvent) {
  if (!props.pending && !props.disabled) emit('click', event);
}
</script>

<template>
  <button type="button" class="ui-control ui-button" :class="'ui-button--' + variant"
    :aria-pressed="pressed" :aria-busy="pending || undefined" :disabled="disabled"
    :aria-disabled="pending || undefined"
    @click="activate">
    <span v-if="icon" class="button-icon">
      <span v-if="pending" class="ui-spinner" aria-hidden="true"></span>
      <UiIcon v-else :name="icon" />
    </span>
    <span class="button-label" :class="{ 'label-pending': pending && !icon }"><slot /></span>
    <span v-if="pending && !icon" class="ui-spinner centered-spinner" aria-hidden="true"></span>
  </button>
</template>

<style scoped>
.ui-button { position: relative; }
.ui-button:has(.button-label:empty) {
  inline-size: var(--ui-control-height);
  padding-inline: 0;
}
.button-icon { display: grid; place-items: center; flex: 0 0 14px; block-size: 14px; }
.button-label:empty { display: none; }
.label-pending { opacity: 0; }
.centered-spinner { position: absolute; inset: 0; margin: auto; }
</style>
