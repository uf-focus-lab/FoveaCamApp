<script setup lang="ts">
import { ref, useTemplateRef, watch } from "vue";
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
  /** The trigger says the action beside its icon. */
  labelled?: boolean;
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

// The gesture that asked must not answer: neither a held key nor the second click of a double click.
const freshOnly = (event: KeyboardEvent) => { if (event.repeat) event.preventDefault(); };

// The question goes when its trigger moves away from it.
const close = () => { open.value = false; };
const scrolled = (event: Event) => { if ((event.target as Node).contains(trigger.value)) close(); };
watch(open, (shown, _, onCleanup) => {
  if (!shown) return;
  document.addEventListener("scroll", scrolled, true);
  document.addEventListener("fullscreenchange", close);
  onCleanup(() => {
    document.removeEventListener("scroll", scrolled, true);
    document.removeEventListener("fullscreenchange", close);
  });
});

function confirm(event: MouseEvent) {
  if (event.detail > 1) return;
  open.value = false;
  emit("confirm");
}
</script>

<!-- What stands in the slot is the trigger, in place of the icon button. -->
<template>
  <div v-if="$slots.default" ref="trigger" v-bind="$attrs" class="confirm-area" :class="{ asking: open }" role="button" tabindex="0" aria-haspopup="dialog"
    :title="title ?? action" :aria-label="action" :aria-disabled="disabled || undefined"
    @pointerdown="pressed" @click="toggle" @keydown.enter.space.self.prevent="$event.repeat || toggle()">
    <slot />
  </div>
  <button v-else ref="trigger" v-bind="$attrs" type="button" class="ui-control ui-button ui-button--quiet confirm-trigger"
    :class="{ 'is-danger': danger, 'is-labelled': labelled }" :title="disabled && disabledReason ? disabledReason : title ?? action" :aria-label="action"
    :disabled="disabled" @keydown.enter.space="freshOnly">
    <UiIcon :name="icon" /><template v-if="labelled">{{ action }}</template>
  </button>
  <UiPopover v-model:open="open" :anchor="trigger" :label="action">
    <button type="button" class="ui-control ui-button confirm-action"
      :class="danger ? 'is-danger' : 'ui-button--primary'" autofocus @keydown.enter.space="freshOnly" @click="confirm"><UiIcon v-if="$slots.default" :name="icon" />{{ action }}</button>
  </UiPopover>
</template>

<style scoped>
.confirm-trigger:not(.is-labelled) { inline-size: var(--ui-control-height, var(--h-control)); padding: 0; }
.confirm-trigger.is-danger { color: var(--ui-danger, var(--danger-text)); }
/* Apart from the harmless controls before it; the last thing of another question is its popover. */
:not(.ui-popover) + .confirm-trigger.is-danger { margin-inline-start: var(--sp-4); }
.confirm-area { cursor: pointer; }
.confirm-area.asking { outline: 2px solid var(--warn); outline-offset: 0; }
.confirm-area:not(.asking):focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 0; }
.confirm-action.is-danger { background: var(--danger); border-color: transparent; color: white; }
.confirm-action.is-danger:hover { background: color-mix(in srgb, var(--danger), white 12%); }
</style>
