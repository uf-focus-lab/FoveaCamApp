<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import UiNumberField from "@src/ui/UiNumberField.vue";
import type { Session } from "@lib/orchestrator/client";
import type { MultiFoveaContract } from "./contract";
import { useWideEdits } from "./wide-edits";
import { EXPOSURE_DIGITS, EXPOSURE_STEP_MS, msBounds, msOf, usOf } from "./exposure-ms";

const props = defineProps<{ session: Session<MultiFoveaContract> }>();
const { telemetry } = props.session;
const same = (value: number) => value, whole = ({ min, max }: { min: number; max: number }) => ({ min, max });
/** In the order of a camera tile's caption. */
const fields = [
  { key: "exposureUs", label: "Wide exposure", unit: "ms", digits: EXPOSURE_DIGITS, step: EXPOSURE_STEP_MS, bounds: msBounds, shown: msOf, kept: usOf },
  { key: "gainDb", label: "Wide gain", unit: "dB", digits: 1, step: 0.5, bounds: whole, shown: same, kept: same },
  { key: "fps", label: "Wide frame rate", unit: "fps", digits: 1, step: 1, bounds: whole, shown: same, kept: same },
] as const;
const { edits, edit } = useWideEdits((key, value) => props.session.call("setWideControl", { key, value }));
</script>

<template>
  <div class="wide-tools ui-small">
    <template v-for="f in fields" :key="f.key">
      <UiNumberField v-if="telemetry.wideControls?.[f.key]"
        :label="f.label" :title="f.label" :step="f.step" :digits="f.digits" :unit="f.unit"
        v-bind="f.bounds(telemetry.wideControls[f.key]!)"
        :model-value="f.shown(edits[f.key] ?? telemetry.wideControls[f.key]!.value)"
        @update:model-value="edit(f.key, f.kept($event))" />
    </template>
  </div>
</template>

<style scoped>
.wide-tools { display: flex; align-items: center; gap: var(--sp-6); }
.wide-tools .number { max-width: var(--w-select); flex: 1; }
</style>
