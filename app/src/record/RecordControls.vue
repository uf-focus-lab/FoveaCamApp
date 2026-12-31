<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Where the next recording goes, `<folder>/<name>.fcap`, and its start. -->
<script setup lang="ts">
import { ref } from "vue";
import { useSaveFields } from "@lib/save-path";
import SavePathField from "@src/components/SavePathField.vue";
import "@src/ui/native-controls.css";
import UiButton from "@src/ui/UiButton.vue";
import { current_recording, recordingFile } from ".";

const emit = defineEmits(["exit"]);

if (!current_recording.value)
  throw new Error("RecordControls requires an active Recording context");

const recording = current_recording.value;
const { save_path, sequence } = useSaveFields(recording);
const valid = ref(false);
const EXTENSION = recordingFile("");

async function start() {
  if (!valid.value) return;
  if (await recording.startInRun(save_path.value, sequence.value)) emit("exit");
}
</script>

<template>
  <div class="record-popup ui-controls native-controls" role="dialog" aria-label="Recording destination">
    <SavePathField v-model:dir="save_path" v-model:name="sequence" v-model:valid="valid" :ext="sequence.endsWith(EXTENSION) ? '' : EXTENSION" class="path" focus-name
      title="Recording destination" @submit="start" />
    <UiButton variant="primary" icon="record" :disabled="!valid" @click="start">Start</UiButton>
    <UiButton variant="quiet" @click="emit('exit')">Cancel</UiButton>
  </div>
</template>

<style scoped>
.record-popup {
  position: absolute;
  inset: var(--sp-4) var(--sp-8) auto auto;
  display: flex;
  gap: var(--sp-4);
  box-sizing: border-box;
  inline-size: min(70ch, 100% - 2 * var(--sp-8));
  padding: var(--sp-8);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg-app);
  box-shadow: 0 6px 18px var(--shadow);
  font-size: var(--fs-body);
}
.path { flex: 1; }
</style>
