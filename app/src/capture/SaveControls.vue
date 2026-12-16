<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useSaveFields } from "@lib/save-path";
import { useAsyncComputed } from "@lib/util/vue";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { faSave, faSpinner, faTrash } from "@fortawesome/free-solid-svg-icons";
import UiSegmented from "@src/ui/UiSegmented.vue";
import "@src/ui/native-controls.css";
import Capture from ".";
import { NoCheck } from "@lib/util/vue";
const props = defineProps({
  capture: {
    // `instanceof Capture` still holds (the facade is a real `Capture`
    // instance), but its shape changed enough that a plain `type: Capture`
    // validator adds no value here — same `NoCheck` convention `StreamView.vue`
    // uses for non-primitive props.
    type: NoCheck<Capture>(),
    required: true,
  },
  data_ready: {
    type: Boolean,
    default: false,
  },
  saving: {
    type: Boolean,
    default: false,
  },
  locked: {
    type: Boolean,
    default: false,
  },
  png16: {
    type: Boolean,
    default: false,
  },
});
const emit = defineEmits<{
  save: [directory: string, sequence: string, img_format: string];
  exit: [];
}>();
const sequence_element = ref<HTMLInputElement | null>(null);
watch(sequence_element, (el) => el?.focus());

const { save_path, sequence } = useSaveFields(props.capture);
type ImageFormat = "png" | "jpg" | "bmp" | "tiff";
const img_format = ref<ImageFormat | null>("png");
const busy = computed(() => props.saving || props.locked);
const formats = computed(() => (["png", "jpg", "bmp", "tiff"] as const).map(value => ({
  value, label: `.${value}`, disabled: busy.value,
})));

const path_valid = useAsyncComputed(
  () => window.foveaBridge.validateWritablePath(save_path.value),
  false,
);

const resolved_seq_path = useAsyncComputed(
  () => window.foveaBridge.resolvePath(save_path.value, sequence.value),
  "",
);
const seq_valid = useAsyncComputed(
  async () =>
    resolved_seq_path.value !== "" &&
    !(await window.foveaBridge.pathExists(resolved_seq_path.value)),
  true,
);

function save() {
  if (!props.data_ready || !path_valid.value || !seq_valid.value || busy.value) return;
  emit("save", save_path.value, sequence.value, props.png16 ? "png" : img_format.value ?? "png");
}
</script>

<template>
  <div class="save-controls ui-controls native-controls">
    <div
      class="path-select"
      :class="{ invalid: !(path_valid && seq_valid) }"
      @keydown.enter="save"
    >
      <div
        class="directory"
        :class="{ invalid: !path_valid }"
        :style="{
          maxWidth: save_path.length + 'ch',
        }"
      >
        <input
          type="text"
          v-model="save_path"
          placeholder="Select save directory..."
          :disabled="busy"
        />
      </div>
      <div style="padding: 0.5ch">/</div>
      <div class="sequence" :class="{ invalid: !seq_valid }">
        <input
          type="text"
          v-model="sequence"
          ref="sequence_element"
          :disabled="busy"
          :style="{
            width: sequence.length + 'ch',
          }"
        />
      </div>
    </div>
    <span v-if="png16" class="fixed-extension" title="16-bit data is saved as PNG">.png</span>
    <UiSegmented v-else v-model="img_format" label="Image format" :options="formats" />
    <button
      @click="save"
      class="action green"
      title="Save"
      aria-label="Save"
      :aria-busy="saving || undefined"
      :disabled="!data_ready || !path_valid || !seq_valid || busy"
    >
      <Icon :icon="saving ? faSpinner : faSave" :spin="saving" />
    </button>
    <button @click="emit('exit')" class="action red" title="Discard" aria-label="Discard" :disabled="busy">
      <Icon :icon="faTrash" />
    </button>
  </div>
</template>

<style lang="scss">
.save-controls {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  gap: 1em;
  padding: 0 1rem;
  border-radius: 8px;
  justify-content: space-evenly;
  border-bottom: 1px solid var(--tint-4);
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
}

.fixed-extension {
  font-family: var(--font-mono);
  color: var(--text-faint);
}

.path-select {
  display: flex;
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--tint-3);
  border-radius: 4px;
  background-color: var(--tint-1);
  flex-grow: 1;
  align-items: center;
  padding: 0.2em 0.5em;
  &:focus-within {
    outline: 1px solid var(--accent-bright);
  }
  &.invalid {
    outline: 1px solid var(--danger) !important;
  }
  * {
    font-family: var(--font-mono);
  }
  & > * {
    padding: 0;
    margin: 0;
    font-size: 0.8em;
    color: var(--text);
    &.directory {
      flex-grow: 1;
    }
    &.invalid,
    &.invalid * {
      color: var(--danger-text);
      opacity: 1;
    }
    &:not(.invalid):not(:focus):not(:focus-within):not(:hover) {
      opacity: 0.8;
    }
  }
  & > * > * {
    width: 100%;
    padding: 0;
    margin: 0;
  }
  input[type="text"] {
    font-size: 1em;
    border-radius: 0;
    width: 100%;
    border: none;
    background: none;
    color: inherit;
    overflow: hidden;
    text-overflow: ellipsis;
    outline: none;
  }
}

button.action {
  display: flex;
  gap: 1ch;
  align-items: center;
  padding: 0.6em 0.8em;
  border: none;
  border-radius: 4px;
  color: var(--text);
  font-weight: 600;
  &.green {
    background: var(--ok);
  }
  &.red {
    background: var(--danger);
  }
}

button.action:hover:not(:disabled) {
  filter: brightness(1.2);
}

button.action:disabled {
  background-color: var(--tint-2);
  cursor: not-allowed;
  opacity: 0.5;
}
</style>
