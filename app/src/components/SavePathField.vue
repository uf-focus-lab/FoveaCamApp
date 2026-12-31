<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, useTemplateRef, watch } from "vue";
import UiFieldValidation from "@src/ui/UiFieldValidation.vue";

const props = defineProps<{
  /** Appended to the name when checking for an existing file, such as ".fcap". */
  ext?: string;
  disabled?: boolean;
  /** The name takes the focus when the field appears. */
  focusName?: boolean;
}>();
const dir = defineModel<string>("dir", { required: true });
const name = defineModel<string>("name", { required: true });
const valid = defineModel<boolean>("valid", { default: false });
const emit = defineEmits<{ submit: [] }>();
const id = useId();

const target = ref("");
const dirValid = ref<boolean | null>(null);
const nameFree = ref<boolean | null>(null);
const validationFailed = ref(false);

watch([dir, name, () => props.ext], async ([folder, filename, ext], _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  dirValid.value = null;
  nameFree.value = null;
  target.value = "";
  validationFailed.value = false;
  if (!folder) return;
  try {
    const writable = await window.foveaBridge.validateWritablePath(folder);
    if (!current) return;
    dirValid.value = writable;
    if (!writable || !filename.trim()) return;
    const path = await window.foveaBridge.resolvePath(folder, filename + (ext ?? ""));
    if (!current) return;
    target.value = path;
    const exists = await window.foveaBridge.pathExists(path);
    if (current) nameFree.value = !exists;
  } catch {
    if (current) validationFailed.value = true;
  }
}, { immediate: true, flush: "sync" });

const problem = computed(() => {
  if (!dir.value) return "Choose a folder";
  if (validationFailed.value) return "Could not verify the save path";
  if (dirValid.value === false) return "Folder is not writable";
  if (!name.value.trim()) return "Enter a name";
  if (nameFree.value === false) return `${name.value}${props.ext ?? ""} already exists`;
  return "";
});
const invalid = computed(() => Boolean(problem.value));
const ok = computed(() => dirValid.value === true && nameFree.value === true);
watch(ok, (value) => (valid.value = value), { immediate: true, flush: "sync" });

async function submit() {
  // Let a pending v-model update reach the props and invalidate the current check.
  await nextTick();
  if (!props.disabled && ok.value) emit("submit");
}

// Show the folder's tail, where paths differ, unless it is being edited.
const dirInput = useTemplateRef<HTMLInputElement>("dirInput");
function showTail() {
  const el = dirInput.value;
  if (el && document.activeElement !== el) el.scrollLeft = el.scrollWidth;
}
const nameInput = useTemplateRef<HTMLInputElement>("nameInput");
onMounted(() => { showTail(); if (props.focusName) void nextTick(() => nameInput.value?.focus()); }); // once what holds the field is shown
watch(dir, () => requestAnimationFrame(showTail));
</script>

<template>
  <div :id="id" class="save-path-field" :class="{ invalid }" :data-disabled="disabled || undefined" :title="target || undefined">
    <input v-model="dir" class="dir" :class="{ bad: dirValid === false }" aria-label="Folder" spellcheck="false"
      ref="dirInput" :disabled="disabled" @blur="showTail" @keydown.enter="submit" />
    <span class="sep" aria-hidden="true">/</span>
    <input ref="nameInput" v-model="name" class="name" :class="{ bad: nameFree === false }" aria-label="Name" spellcheck="false"
      :disabled="disabled" :style="{ inlineSize: Math.max(4, name.length + 1) + 'ch' }" @keydown.enter="submit" />
    <span v-if="ext" class="ext">{{ ext }}</span>
    <UiFieldValidation :id="id" :invalid="invalid" :message="problem" />
  </div>
</template>

<style scoped>
.save-path-field {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  min-inline-size: 0;
  max-inline-size: calc(var(--w-slider) + var(--w-slider));
  block-size: var(--ui-control-height, var(--h-control));
  padding: 0 var(--sp-6) 0 var(--sp-2);
  border: 1px solid var(--ui-border, var(--border-strong));
  border-radius: var(--ui-radius, var(--radius));
  background: var(--ui-bg, var(--bg-app));
  font-variant-numeric: tabular-nums;
}
.save-path-field:focus-within { outline: 2px solid var(--ui-focus, var(--accent-bright)); outline-offset: 1px; }
.save-path-field.invalid { border-color: var(--ui-danger, var(--danger-text)); }
.save-path-field[data-disabled] { opacity: .55; }
input {
  min-inline-size: 0;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: inherit;
  font: inherit;
}
.dir { flex: 1 1 12ch; color: var(--ui-muted, var(--text-muted)); text-align: left; text-overflow: ellipsis; padding-inline-start: var(--sp-4); }
.name { flex: 0 1 auto; color: var(--ui-text, var(--text)); }
.bad { text-decoration: underline wavy var(--ui-danger, var(--danger-text)) 1px; text-underline-offset: 3px; }
.sep, .ext { flex: none; color: var(--ui-muted, var(--text-muted)); }
.sep { padding-inline: var(--sp-4); }
</style>
