<script setup lang="ts">
import { onUnmounted, ref } from "vue";
import UiButton from "@src/ui/UiButton.vue";

const props = withDefaults(defineProps<{
  title: string;
  icon?: string;
  /** Written to the clipboard, unless `copy` does it. */
  text?: string;
  copy?: () => Promise<unknown>;
  disabled?: boolean;
}>(), { icon: "copy" });

const outcome = ref<"check" | "warning">();
let timer: ReturnType<typeof setTimeout> | undefined;
onUnmounted(() => clearTimeout(timer));
async function run() {
  try {
    await (props.copy?.() ?? navigator.clipboard.writeText(props.text ?? ""));
    outcome.value = "check";
  } catch {
    outcome.value = "warning";
  }
  clearTimeout(timer);
  timer = setTimeout(() => { outcome.value = undefined; }, 1200);
}
</script>

<template>
  <UiButton variant="quiet" :icon="outcome ?? icon" :title="title" :aria-label="title" :disabled="disabled" @click="run"><slot /></UiButton>
</template>
