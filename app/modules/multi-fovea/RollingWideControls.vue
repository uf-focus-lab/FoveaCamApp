<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import UiNumberField from "@src/ui/UiNumberField.vue";
import type { Session } from "@lib/orchestrator/client";
import type { MultiFoveaContract } from "./contract";
import { useWideEdits } from "./wide-edits";

const props = defineProps<{ session: Session<MultiFoveaContract> }>();
const { telemetry } = props.session;
const fields = [
  { key: "fps", label: "Wide frame rate", unit: "fps", digits: 1, step: 1 },
  { key: "gainDb", label: "Wide gain", unit: "dB", digits: 1, step: 0.5 },
  { key: "exposureUs", label: "Wide exposure", unit: "µs", digits: 0, step: 100 },
] as const;
const { edits, edit } = useWideEdits((key, value) => props.session.call("setWideControl", { key, value }));
</script>

<template>
  <div class="wide-tools ui-small">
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
.wide-tools { display: flex; align-items: center; gap: var(--sp-6); }
.wide-tools .number { max-width: var(--w-select); flex: 1; }
.wide-tools .number:nth-child(3) { max-width: var(--w-choice); flex-grow: 1.22; }
</style>
