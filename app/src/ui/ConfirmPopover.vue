<script setup lang="ts">
import { ref, useTemplateRef } from "vue";
import UiIcon from "./UiIcon.vue";
import UiPopover from "./UiPopover.vue";

defineOptions({ inheritAttrs: false });
const props = defineProps<{
  /** Icon of the trigger, or of the confirm button where the slot is the trigger. */
  icon: string;
  /** The action, as the trigger tooltip and the confirm button label. */
  action: string;
  /** The trigger tooltip, where the action alone says too little. */
  title?: string;
  danger?: boolean;
  disabled?: boolean;
  /** The trigger tooltip while disabled. */
  disabledReason?: string;
}>();
const emit = defineEmits<{ confirm: [] }>();
const open = ref(false);
const trigger = useTemplateRef<HTMLElement>("trigger");

// The press that closes an open popover must not open it again.
let closing = false;
const pressed = () => { closing = open.value; };
function toggle() {
  if (!props.disabled) open.value = !closing;
  closing = false;
}

function confirm() {
  open.value = false;
  emit("confirm");
}
</script>

<!-- What stands in the slot is the trigger, in place of the icon button. -->
<template>
  <div v-if="$slots.default" ref="trigger" v-bind="$attrs" class="confirm-area" role="button" tabindex="0" aria-haspopup="dialog"
    :title="title ?? action" :aria-label="action" :aria-disabled="disabled || undefined"
    @pointerdown="pressed" @click="toggle" @keydown.enter.space.self.prevent="toggle">
    <slot />
  </div>
  <button v-else ref="trigger" v-bind="$attrs" type="button" class="ui-control ui-button ui-button--quiet confirm-trigger"
    :class="{ 'is-danger': danger }" :title="disabled && disabledReason ? disabledReason : title ?? action" :aria-label="action"
    :disabled="disabled">
    <UiIcon :name="icon" />
  </button>
  <UiPopover v-model:open="open" :anchor="trigger" :label="action">
    <button type="button" class="ui-control ui-button confirm-action"
      :class="danger ? 'is-danger' : 'ui-button--primary'" autofocus @click="confirm"><UiIcon v-if="$slots.default" :name="icon" />{{ action }}</button>
  </UiPopover>
</template>

<style scoped>
.confirm-trigger { inline-size: var(--ui-control-height, 24px); padding: 0; }
.confirm-trigger.is-danger:not(:disabled):hover { color: var(--ui-danger, var(--danger-text)); }
.confirm-area { cursor: pointer; }
.confirm-area:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 1px; }
.confirm-action.is-danger { background: var(--danger); border-color: transparent; color: white; }
.confirm-action.is-danger:hover { background: color-mix(in srgb, var(--danger), white 12%); }
</style>
