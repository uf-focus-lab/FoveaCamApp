<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { onBeforeUnmount, reactive } from "vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import type { Session } from "@lib/orchestrator/client";
import type { MultiFoveaContract, WideControl } from "./contract";

const props = defineProps<{ session: Session<MultiFoveaContract> }>();
const { telemetry } = props.session;
const fields = [
  { key: "fps", label: "Wide frame rate", unit: "fps", digits: 1, step: 1 },
  { key: "gainDb", label: "Wide gain", unit: "dB", digits: 1, step: 0.5 },
  { key: "exposureUs", label: "Wide exposure", unit: "µs", digits: 0, step: 100 },
] as const;
const edits = reactive<Partial<Record<WideControl, number>>>({});
let timer: ReturnType<typeof setTimeout>;
let sending = false;
let closed = false;

function edit(key: WideControl, value: number) {
  edits[key] = value;
  clearTimeout(timer);
  timer = setTimeout(flush, 140);
}

async function flush() {
  if (sending || closed) return;
  sending = true;
  try {
    for (const { key } of fields) {
      const value = edits[key];
      if (value === undefined || closed) continue;
      await props.session.call("setWideControl", { key, value }).catch(() => {});
      if (edits[key] === value) delete edits[key];
    }
  } finally {
    sending = false;
    if (Object.keys(edits).length) void flush();
  }
}
onBeforeUnmount(() => { closed = true; clearTimeout(timer); });
</script>

<template>
  <div class="wide-tools">
    <template v-for="f in fields" :key="f.key">
      <UiNumberField v-if="telemetry.wideControls?.[f.key]"
        :label="f.label" :title="f.label" :step="f.step" :digits="f.digits" :unit="f.unit"
        :min="telemetry.wideControls[f.key]!.min" :max="telemetry.wideControls[f.key]!.max"
        :model-value="edits[f.key] ?? telemetry.wideControls[f.key]!.value"
        @update:model-value="edit(f.key, $event)" />
    </template>
  </div>
</template>

<style scoped>
.wide-tools { display: flex; align-items: center; gap: 6px; }
.wide-tools .number { max-width: 92px; flex: 1; }
.wide-tools .number:nth-child(3) { max-width: 108px; flex-grow: 1.22; }
</style>
