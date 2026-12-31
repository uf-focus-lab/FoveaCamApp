<script setup lang="ts">
import { onMounted, useTemplateRef, watch } from "vue";
import UiIcon from "./UiIcon.vue";

const props = defineProps<{ title: string; /** It asks for an answer: a press outside is none. */ decision?: boolean }>();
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
  if (!props.decision && event.target === dialog.value) open.value = false;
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
  border-radius: var(--radius);
  --surface: var(--ui-panel, var(--bg-panel-alt));
  background: var(--surface);
  color: var(--ui-text, var(--text));
  box-shadow: 0 12px 32px var(--shadow, #0008);
}
.ui-dialog::backdrop { background: #0006; }
header { display: flex; align-items: center; gap: var(--sp-8); padding: var(--sp-4) var(--sp-4) var(--sp-4) var(--sp-8); border-bottom: 1px solid var(--ui-divider, var(--border)); }
h2 { flex: 1; margin: 0; font-size: var(--fs-title); font-weight: 600; }
.close { inline-size: var(--h-control); padding: 0; }
.body { padding: var(--sp-8); overflow: auto; }
footer { display: flex; justify-content: flex-end; gap: var(--sp-4); padding: 0 var(--sp-8) var(--sp-8); }
</style>
