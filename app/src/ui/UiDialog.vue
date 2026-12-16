<script setup lang="ts">
import { onMounted, useTemplateRef, watch } from "vue";
import UiIcon from "./UiIcon.vue";

defineProps<{ title: string }>();
const open = defineModel<boolean>("open", { default: false });
const dialog = useTemplateRef<HTMLDialogElement>("dialog");

function sync(value: boolean) {
  const el = dialog.value;
  if (!el || value === el.open) return;
  if (value) el.showModal();
  else el.close();
}
watch(open, sync);
onMounted(() => sync(open.value));

function closeOnBackdrop(event: MouseEvent) {
  if (event.target === dialog.value) open.value = false;
}
</script>

<template>
  <dialog ref="dialog" class="ui-dialog" :aria-label="title" @close="open = false" @click="closeOnBackdrop">
    <header>
      <h2>{{ title }}</h2>
      <button type="button" class="ui-control ui-button ui-button--quiet close" title="Close" aria-label="Close"
        @click="open = false"><UiIcon name="close" /></button>
    </header>
    <div class="body"><slot /></div>
    <footer v-if="$slots.actions"><slot name="actions" /></footer>
  </dialog>
</template>

<style scoped>
.ui-dialog {
  min-inline-size: 280px;
  max-inline-size: min(560px, calc(100vw - 32px));
  max-block-size: calc(100vh - 32px);
  padding: 0;
  border: 1px solid var(--ui-divider, var(--border-strong));
  border-radius: calc(var(--ui-radius, 5px) + 2px);
  background: var(--ui-panel, var(--bg-panel-alt));
  color: var(--ui-text, var(--text));
  box-shadow: 0 12px 32px var(--shadow, #0008);
}
.ui-dialog::backdrop { background: #0006; }
header { display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 12px; border-bottom: 1px solid var(--ui-divider, var(--border)); }
h2 { flex: 1; margin: 0; font-size: 13px; font-weight: 600; }
.close { inline-size: var(--ui-control-height, 24px); padding: 0; }
.body { padding: 12px; overflow: auto; }
footer { display: flex; justify-content: flex-end; gap: 8px; padding: 0 12px 12px; }
</style>
