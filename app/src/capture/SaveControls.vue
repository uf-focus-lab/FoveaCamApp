<script setup lang="ts">
import UiPageBar from "@src/ui/UiPageBar.vue";
import { computed, ref } from "vue";
import { useSaveFields } from "@lib/save-path";
import SavePathField from "@src/components/SavePathField.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import UiButton from "@src/ui/UiButton.vue";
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

const { save_path, sequence } = useSaveFields(props.capture);
type ImageFormat = "png" | "jpg" | "bmp" | "tiff";
const img_format = ref<ImageFormat | null>("png");
const busy = computed(() => props.saving || props.locked);
const formats = computed(() => (["png", "jpg", "bmp", "tiff"] as const).map(value => ({
  value, label: `.${value}`, disabled: busy.value,
})));

const path_valid = ref(false);
function save() {
  if (!props.data_ready || !path_valid.value || busy.value) return;
  emit("save", save_path.value, sequence.value, props.png16 ? "png" : img_format.value ?? "png");
}
</script>

<template>
  <UiPageBar as="div" class="save-controls ui-controls native-controls">
    <SavePathField v-model:dir="save_path" v-model:name="sequence" v-model:valid="path_valid" class="path" focus-name :disabled="busy" @submit="save" />
    <!-- Between the path and the buttons, so that the buttons stay where they are. -->
    <slot name="fault" />
    <span v-if="png16" class="ext" title="16-bit data is saved as PNG">.png</span>
    <UiSegmented v-else v-model="img_format" label="Image format" :options="formats" />
    <UiButton icon="save" variant="primary" :title="`Save to ${save_path}/${sequence}`" :pending="saving" :disabled="!saving && (!data_ready || !path_valid || busy)" @click="save">Save</UiButton>
    <slot />
    <span class="discard"><ConfirmPopover icon="trash" action="Discard capture" danger :disabled="busy" @confirm="emit('exit')" /></span>
  </UiPageBar>
</template>

<style scoped>
.path { flex: 1 1 calc(var(--w-slider-min) + var(--w-choice)); }
.discard:not(:hover, :focus-within) { --ui-danger: var(--text-muted); }
.ext { color: var(--text-muted); font-size: var(--fs-label); }
@media (max-width: 700px) {
  .save-controls { flex-wrap: wrap; }
  .path { flex-basis: 100%; }
}
</style>
