<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { ref, useTemplateRef } from "vue";
import UiButton from "@src/ui/UiButton.vue";
import UiPopover from "@src/ui/UiPopover.vue";
import type { AxisChoice } from "./records";

/** One conflicting axis's answer: Keep at once, Replace behind a confirm. */
const props = defineProps<{ choice: AxisChoice | null; action: string; disabled?: boolean;
  /** No run can take an answer: it shows, but asks for none. */
  ended?: boolean }>();
const emit = defineEmits<{ choose: [AxisChoice] }>();
const open = ref(false);
const replace = useTemplateRef<HTMLButtonElement>("replace");
function confirm() {
  open.value = false;
  emit("choose", "replace");
}
</script>

<template>
  <span class="keep-replace-root">
  <div class="ui-segmented ui-small keep-replace" :class="{ open: !props.choice && !ended }" role="radiogroup" :aria-label="action">
    <button type="button" role="radio" class="ui-control" :class="{ 'is-selected': props.choice === 'keep' }"
      :aria-checked="props.choice === 'keep'" :disabled="disabled" title="Keep the stored axis"
      @click="emit('choose', 'keep')">{{ props.choice === 'keep' ? '◇ Keep' : 'Keep' }}</button>
    <button ref="replace" type="button" role="radio" class="ui-control" :class="{ 'is-selected': props.choice === 'replace' }"
      :aria-checked="props.choice === 'replace'" :disabled="disabled" :title="action">{{ props.choice === 'replace' ? '→ Replace' : 'Replace' }}</button>
  </div>
  <UiPopover v-model:open="open" :anchor="replace" :label="action">
    <UiButton variant="primary" autofocus @click="confirm">{{ action }}</UiButton>
  </UiPopover>
  </span>
</template>

<style scoped>
.keep-replace-root { display: inline-flex; }
.keep-replace { font-size: var(--fs-label); }
.keep-replace button { inline-size: calc(9ch + 12px); padding-inline: var(--sp-6); box-sizing: border-box; justify-content: center; }
.keep-replace.open { border-color: var(--decide); }
.keep-replace button.is-selected { font-weight: var(--fw-strong); }
</style>
